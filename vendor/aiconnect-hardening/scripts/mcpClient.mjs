// A small MCP client over Streamable HTTP, with no dependency, so the pen test runs from any folder. It
// reads answers sent as JSON or as an event stream, and keeps the session the server gives, if any.

const PROTOCOL_VERSION = '2025-06-18';

function parseBody(text, contentType) {
  if (!text) {
    return null;
  }
  if (!contentType.includes('text/event-stream')) {
    return JSON.parse(text);
  }
  const data = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
  return data.length ? JSON.parse(data.at(-1)) : null;
}

// The JSON-RPC message of an answer, or null when the body is no JSON-RPC message (a proxy's error page).
function readMessage(text, contentType) {
  try {
    return parseBody(text, contentType);
  } catch {
    return null;
  }
}

// What the model reads of a tool result, as the AI Connect SDK writes it (packages/core/src/mcpToolResult.ts): the
// text of a result of text blocks alone, else one JSON document of every block and of structured content that no
// text block holds. The bytes of an image, a sound or a binary resource stay out, replaced by their size.
const NOT_INCLUDED = 'not included';

function textValue(text) {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? parsed : text;
  } catch {
    return text;
  }
}

const decodedSize = (base64) => Math.floor((base64.length * 3) / 4) - (base64.length - base64.replace(/=+$/, '').length);

function blockValue(block) {
  const { type, uri, mimeType } = block;
  if (type === 'text') {
    return textValue(block.text);
  }
  if (type === 'image' || type === 'audio') {
    return { type, mimeType, size: decodedSize(block.data), data: NOT_INCLUDED };
  }
  if (type === 'resource_link') {
    return { type, name: block.name, title: block.title, uri, description: block.description, mimeType, size: block.size };
  }
  if (type === 'resource') {
    const { resource } = block;
    return 'text' in resource
      ? { type, uri: resource.uri, mimeType: resource.mimeType, text: textValue(resource.text) }
      : { type, uri: resource.uri, mimeType: resource.mimeType, size: decodedSize(resource.blob), data: NOT_INCLUDED };
  }
  return { type, data: NOT_INCLUDED };
}

function mirrors(block, structured) {
  try {
    return block.type === 'text' && JSON.stringify(JSON.parse(block.text)) === JSON.stringify(structured);
  } catch {
    return false;
  }
}

export function resultText({ content = [], structuredContent } = {}) {
  const held = structuredContent === undefined || content.some((block) => mirrors(block, structuredContent));
  const structured = held ? undefined : structuredContent;
  if (structured === undefined && content.every((block) => block.type === 'text')) {
    return content.map((block) => block.text).join('\n');
  }
  return content.length === 0
    ? JSON.stringify(structured)
    : JSON.stringify({ content: content.map(blockValue), structuredContent: structured });
}

export function createMcpClient(url, extraHeaders = {}) {
  let sessionId = null;
  let nextId = 1;

  async function post(body) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
      ...extraHeaders,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    };
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    sessionId = response.headers.get('mcp-session-id') ?? sessionId;
    const text = await response.text();
    return { status: response.status, message: readMessage(text, response.headers.get('content-type') ?? ''), text };
  }

  // One request; returns { status, result, error } with the HTTP status kept for rate limit checks.
  async function request(method, params = {}) {
    const { status, message, text } = await post({ jsonrpc: '2.0', id: nextId++, method, params });
    return { status, result: message?.result ?? null, error: message?.error ?? (message ? null : text) };
  }

  async function initialize() {
    const answer = await request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'aiconnect-pentest', version: '1.0.0' },
    });
    if (answer.result) {
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    }
    return answer;
  }

  async function listTools() {
    const answer = await request('tools/list');
    return { ...answer, tools: answer.result?.tools ?? [] };
  }

  // A tool call, with the text the model reads of its result.
  async function callTool(name, args) {
    const answer = await request('tools/call', { name, arguments: args });
    const text = answer.result ? resultText(answer.result) : '';
    return { ...answer, text, isError: Boolean(answer.result?.isError) };
  }

  return { initialize, listTools, callTool, request };
}
