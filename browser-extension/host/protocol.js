/**
 * Native Messaging framing.
 *
 * Firefox native messaging uses a 4-byte little-endian unsigned integer length
 * prefix followed by a UTF-8 JSON payload. Host -> extension messages are
 * capped at 1 MB by Firefox; extension -> host frames are capped at 10 MB here
 * to keep a buggy or hostile peer from forcing huge allocations.
 */

export const MAX_INBOUND_BYTES = 10 * 1024 * 1024;
export const MAX_OUTBOUND_BYTES = 1024 * 1024;

const PREFIX_BYTES = 512;
const DISCARD_SLICE_BYTES = 65536;

/**
 * Find the request id near the start of an unparsable frame so the caller can
 * fail only the corresponding request.
 * @param {Buffer} buffer
 * @returns {string|null}
 */
function findRequestId(buffer) {
  const match = /"id":"([^"\\]{1,64})"/.exec(buffer.toString('utf-8', 0, PREFIX_BYTES));
  return match ? match[1] : null;
}

/**
 * Read one length-prefixed JSON message from a stream.
 *
 * Errors marked `recoverable: true` mean the bad frame was fully drained, so
 * the caller can keep reading. Other errors leave the stream unusable.
 *
 * @param {import('stream').Readable} [input=process.stdin]
 * @returns {Promise<object|null>} Parsed message, or null on clean EOF
 */
export async function readMessage(input = process.stdin) {
  const headerBuffer = await readBytes(input, 4);
  if (!headerBuffer) return null; // clean EOF

  const messageLength = headerBuffer.readUInt32LE(0);
  if (messageLength === 0) return {};

  if (messageLength > MAX_INBOUND_BYTES) {
    // Drain the oversized payload so the next header starts at the right byte.
    const prefix = await readBytes(input, Math.min(PREFIX_BYTES, messageLength));
    if (!prefix) throw new Error('Unexpected EOF while reading message');
    let remaining = messageLength - prefix.length;
    while (remaining > 0) {
      const slice = await readBytes(input, Math.min(remaining, DISCARD_SLICE_BYTES));
      if (!slice) throw new Error('Unexpected EOF while reading message');
      remaining -= slice.length;
    }
    throw Object.assign(
      new Error(`Message too large: ${messageLength} bytes (max ${MAX_INBOUND_BYTES})`),
      {
        recoverable: true,
        code: 'MESSAGE_TOO_LARGE',
        messageLength,
        requestId: findRequestId(prefix),
      }
    );
  }

  const messageBuffer = await readBytes(input, messageLength);
  if (!messageBuffer) throw new Error('Unexpected EOF while reading message');

  try {
    return JSON.parse(messageBuffer.toString('utf-8'));
  } catch (error) {
    throw Object.assign(new Error(`Invalid JSON from extension: ${error.message}`), {
      recoverable: true,
      code: 'INVALID_JSON',
      requestId: findRequestId(messageBuffer),
    });
  }
}

/**
 * Write one length-prefixed JSON message to a stream (stdout by default).
 * @param {object} message
 * @param {import('stream').Writable} [output=process.stdout]
 */
export function sendMessage(message, output = process.stdout) {
  const messageBuffer = Buffer.from(JSON.stringify(message), 'utf-8');
  if (messageBuffer.length > MAX_OUTBOUND_BYTES) {
    throw new Error(`Message too large: ${messageBuffer.length} bytes (max ${MAX_OUTBOUND_BYTES})`);
  }
  const headerBuffer = Buffer.alloc(4);
  headerBuffer.writeUInt32LE(messageBuffer.length, 0);
  output.write(headerBuffer);
  output.write(messageBuffer);
}

/**
 * Read exactly `count` bytes from a stream.
 * @param {import('stream').Readable} input
 * @param {number} count
 * @returns {Promise<Buffer|null>} Buffer, or null on clean EOF before any byte
 */
function readBytes(input, count) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytesRead = 0;

    const cleanup = () => {
      input.removeListener('readable', onReadable);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
    };

    const onReadable = () => {
      while (bytesRead < count) {
        const chunk = input.read(count - bytesRead);
        if (chunk === null) return; // wait for more data
        chunks.push(chunk);
        bytesRead += chunk.length;
      }
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onEnd = () => {
      cleanup();
      if (bytesRead === 0) resolve(null);
      else reject(new Error(`Unexpected EOF: expected ${count} bytes, got ${bytesRead}`));
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    input.on('readable', onReadable);
    input.on('end', onEnd);
    input.on('error', onError);
    onReadable();
  });
}
