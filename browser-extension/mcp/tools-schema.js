/**
 * MCP tool definitions for the browser extension front-end.
 *
 * Tool names, argument shapes and annotations mirror the Selenium server in
 * `browser-tool/browser_mcp/server.py`, plus `browser_handoff`. The
 * `browser_evaluate` tool is only advertised when JavaScript execution is
 * explicitly enabled (`allowJs` / BROWSER_MCP_ALLOW_JS=1).
 */

export const SNAPSHOT_MAX = 15000;

export const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
});

export const MUTATING = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
});

export const DESTRUCTIVE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
});

const emptySchema = () => ({ type: 'object', properties: {}, additionalProperties: false });

const refDescription = "Element ref from the latest browser_snapshot, e.g. 'e12'";

function refProperty(description = refDescription) {
  return { type: 'string', description };
}

export const BASE_TOOLS = [
  {
    name: 'browser_navigate',
    description: 'Open a URL in the current tab and return the page snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_back',
    description: 'Go back in history.',
    inputSchema: emptySchema(),
    annotations: MUTATING,
  },
  {
    name: 'browser_forward',
    description: 'Go forward in history.',
    inputSchema: emptySchema(),
    annotations: MUTATING,
  },
  {
    name: 'browser_reload',
    description: 'Reload the current page.',
    inputSchema: emptySchema(),
    annotations: MUTATING,
  },
  {
    name: 'browser_snapshot',
    description: 'Outline of the current page (landmarks, headings, text, interactive elements with refs).',
    inputSchema: {
      type: 'object',
      properties: {
        max_chars: {
          type: 'integer',
          minimum: 1000,
          maximum: 200000,
          default: SNAPSHOT_MAX,
          description: 'Maximum characters of snapshot output',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'browser_get_text',
    description: 'Readable content of the page, or of one element: markdown (keeps links/tables) or plain text.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProperty("Element ref from the latest browser_snapshot (omit for the whole page)"),
        format: {
          type: 'string',
          enum: ['markdown', 'text'],
          default: 'markdown',
          description: 'Extraction format',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Start character, for paging long pages',
        },
        max_chars: {
          type: 'integer',
          minimum: 500,
          maximum: 200000,
          default: 15000,
          description: 'Maximum characters to return',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'browser_click',
    description: 'Click an element, then return the resulting page snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProperty(),
        selector: { type: 'string', description: 'CSS selector, only if no ref fits' },
      },
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_type',
    description: 'Type text into an input, textarea or contenteditable element.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProperty(),
        text: { type: 'string', description: 'Text to type' },
        clear: { type: 'boolean', default: true, description: 'Clear the field first' },
        submit: { type: 'boolean', default: false, description: 'Press Enter afterwards' },
      },
      required: ['ref', 'text'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_fill_form',
    description: 'Fill several form fields at once (text, selects, checkboxes, radios), optionally submitting.',
    inputSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: 'Fields to fill',
          items: {
            type: 'object',
            properties: {
              ref: refProperty(),
              value: {
                anyOf: [{ type: 'string' }, { type: 'boolean' }],
                description: 'Text, option label/value for selects, or true/false for checkboxes/radios',
              },
            },
            required: ['ref', 'value'],
            additionalProperties: false,
          },
        },
        submit_ref: {
          type: 'string',
          description: 'Ref of the submit button to click after filling',
        },
      },
      required: ['fields'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_select_option',
    description: 'Choose option(s) in a <select>.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProperty(),
        values: {
          type: 'array',
          items: { type: 'string' },
          description: 'Option labels (or values); several for multi-selects',
        },
      },
      required: ['ref', 'values'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_hover',
    description: 'Move the mouse over an element (menus, tooltips).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProperty(),
      },
      required: ['ref'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_press_key',
    description: "Press a key (or modifier chord) on the focused element.",
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: "Key or chord: 'Enter', 'Escape', 'ArrowDown', 'Control+a', 'x'",
        },
      },
      required: ['key'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_wait_for',
    description: 'Wait for text to appear/disappear or an element to show up.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Wait until this text is on the page' },
        text_gone: { type: 'string', description: 'Wait until this text disappears' },
        selector: { type: 'string', description: 'Wait until a visible element matches this CSS selector' },
        timeout: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 60,
          default: 10,
          description: 'Timeout in seconds',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'browser_screenshot',
    description: 'Screenshot of the viewport, the full page, or one element.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProperty('Only capture this element'),
        full_page: {
          type: 'boolean',
          default: false,
          description: 'Capture the whole scrollable page, not just the viewport',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'browser_tabs',
    description: 'List, open, switch to, or close tabs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'new', 'select', 'close'],
          default: 'list',
          description: 'Tab operation',
        },
        index: {
          type: 'integer',
          description: 'Tab index for select/close (default: current)',
        },
        url: { type: 'string', description: 'URL to open with action=new' },
      },
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'browser_reset',
    description: 'Close the browser context/tabs and start clean (new profile/cookies, one blank tab).',
    inputSchema: emptySchema(),
    annotations: MUTATING,
  },
  {
    name: 'browser_handoff',
    description: 'Pause agent input and hand control of the live browser to a human (e.g. 2FA, CAPTCHA, trusted click). Blocks until the human finishes or the timeout expires; call browser_snapshot afterwards before using element refs.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Why human control is needed' },
        instructions: { type: 'string', description: 'What the human should do' },
        timeout: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 600,
          default: 120,
          description: 'Maximum handoff duration in seconds',
        },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
];

export const EVALUATE_TOOL = {
  name: 'browser_evaluate',
  description: 'Run JavaScript in the page.',
  inputSchema: {
    type: 'object',
    properties: {
      script: {
        type: 'string',
        description: 'Function body; use `return` to send back a JSON-serializable value',
      },
      ref: {
        type: 'string',
        description: 'Element passed to the script as arguments[0]',
      },
    },
    required: ['script'],
    additionalProperties: false,
  },
  annotations: DESTRUCTIVE,
};

export const BASE_TOOL_NAMES = BASE_TOOLS.map((tool) => tool.name);
export const ALL_TOOL_NAMES = [...BASE_TOOL_NAMES, EVALUATE_TOOL.name];

/**
 * Return the tool definitions advertised by tools/list.
 * @param {{allowJs?: boolean}} [options]
 */
export function getToolDefinitions({ allowJs = false } = {}) {
  const tools = BASE_TOOLS.map((tool) => ({
    ...tool,
    inputSchema: structuredClone(tool.inputSchema),
    annotations: { ...tool.annotations },
  }));
  if (allowJs) {
    tools.push({
      ...EVALUATE_TOOL,
      inputSchema: structuredClone(EVALUATE_TOOL.inputSchema),
      annotations: { ...EVALUATE_TOOL.annotations },
    });
  }
  return tools;
}

export const createToolDefinitions = getToolDefinitions;
export const TOOL_DEFINITIONS = BASE_TOOLS;
export const TOOLS = BASE_TOOLS;

export default { getToolDefinitions, BASE_TOOLS, EVALUATE_TOOL, READ_ONLY, MUTATING, DESTRUCTIVE };
