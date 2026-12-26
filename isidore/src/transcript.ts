import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

/** Isidore task ids are generated as t_ + 12 hex characters. Also accept
 * legacy alphanumeric ids, but never path separators or traversal segments. */
const CONVERSATION_ID = /^t_[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

function inside(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(parent + sep);
}

/**
 * Locate the exact Pi session JSONL for a conversation.
 *
 * The file remains the authoritative raw transcript: unlike Task.tool_calls,
 * its assistant toolCall and toolResult messages retain complete arguments and
 * replies. Reject symlinks and non-regular files because workers can write to
 * their workspace while this service reads the file unsandboxed.
 */
export function findConversationTranscript(workspaceRoot: string, conversationId: string): string | null {
  if (!CONVERSATION_ID.test(conversationId)) return null;
  const root = resolve(workspaceRoot);
  const workspace = resolve(root, conversationId);
  if (!inside(root, workspace) || workspace === root) return null;
  const sessions = join(workspace, "sessions");
  try {
    if (!lstatSync(workspace).isDirectory() || lstatSync(sessions).isSymbolicLink()) return null;
    const realWorkspace = realpathSync(workspace);
    const realSessions = realpathSync(sessions);
    if (realSessions !== join(realWorkspace, "sessions")) return null;
    const found = SessionManager.findById(workspace, conversationId, sessions);
    if (!found) return null;
    const candidate = resolve(found);
    if (dirname(candidate) !== sessions || !inside(realSessions, realpathSync(candidate))) return null;
    if (!lstatSync(candidate).isFile() || lstatSync(candidate).isSymbolicLink()) return null;
    if (dirname(realpathSync(candidate)) !== realSessions) return null;
    return candidate;
  } catch {
    return null;
  }
}
