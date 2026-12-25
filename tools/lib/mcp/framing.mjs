import { isPlainObject } from './tools.mjs';

// One JSON-RPC message may not exceed 4 MiB; pending input stays bounded so a
// peer that never terminates a frame cannot grow the buffer until OOM.
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_HEADER_BYTES = 8 * 1024;
export const MAX_SKIP_BYTES = MAX_FRAME_BYTES * 4;
export const BODY_PEEK_LIMIT = 4096;
export const FRAME_TOO_LARGE = { code: -32600, message: `Invalid Request: frame exceeds ${MAX_FRAME_BYTES}-byte limit` };
export const HEADED_PREFIX_RE = /^content-(?:length|type)\s*:/i;

export function classifyPostHeaderChunk(buf) {
  let start = 0;
  while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
  const trimmed = start > 0 ? buf.subarray(start) : buf;
  if (trimmed.length === 0) return 'need-more';
  const head = trimmed.subarray(0, 32).toString('utf8');
  if (HEADED_PREFIX_RE.test(head)) return 'new-frame';
  const nl = trimmed.indexOf(0x0a);
  if (nl !== -1) {
    try {
      const parsed = JSON.parse(trimmed.subarray(0, nl).toString('utf8').trim());
      if (isPlainObject(parsed) && parsed.jsonrpc === '2.0' && typeof parsed.method === 'string') return 'new-frame';
    } catch { /* not a standalone JSON-RPC line */ }
    return 'body';
  }
  if (trimmed.length >= BODY_PEEK_LIMIT) return 'body';
  if (trimmed[0] === 0x7b) return 'need-more';
  const lower = head.toLowerCase();
  if ('content-length:'.startsWith(lower) || 'content-type:'.startsWith(lower)) return 'need-more';
  return 'body';
}

export function extractFrames(inputBuf) {
  let buf = inputBuf;
  const frames = [];
  while (buf.length > 0) {
    let start = 0;
    while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
    if (start > 0) buf = buf.subarray(start);
    if (buf.length === 0) break;

    const nlIdx = buf.indexOf(0x0a);
    if (nlIdx === -1) break;
    const firstLine = buf.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
    if (HEADED_PREFIX_RE.test(firstLine)) {
      const crlfIdx = buf.indexOf('\r\n\r\n');
      const lfIdx = buf.indexOf('\n\n');
      const headerEnd = crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx) ? crlfIdx : lfIdx;
      const sepLen = headerEnd === crlfIdx && crlfIdx !== -1 ? 4 : 2;
      if (headerEnd === -1) {
        if (buf.length > MAX_HEADER_BYTES) {
          frames.push({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
          return { frames, remaining: Buffer.alloc(0), skipBytes: 0, skipBodyPeek: false, skipHeader: true, skipHeaderAtBol: false, tail: buf.subarray(nlIdx) };
        }
        break;
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        frames.push({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
        buf = buf.subarray(headerEnd + sepLen);
        continue;
      }

      const match = buf.subarray(0, headerEnd).toString('utf8').match(/^content-length\s*:\s*(\d+)\s*$/im);
      const len = match ? Number.parseInt(match[1], 10) : -1;
      if (!match || len < 0) {
        buf = buf.subarray(headerEnd + sepLen);
        frames.push({ raw: null, framing: 'content-length', parseError: 'Invalid Content-Length header' });
        continue;
      }
      const bodyStart = headerEnd + sepLen;
      if (!Number.isSafeInteger(len) || len > MAX_FRAME_BYTES) {
        frames.push({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
        // Absurdly huge declared lengths never enter discard mode so the session cannot be locked until EOF.
        if (!Number.isSafeInteger(len) || len > MAX_SKIP_BYTES) {
          buf = buf.subarray(bodyStart);
          continue;
        }
        const available = buf.length - bodyStart;
        if (available >= len) {
          buf = buf.subarray(bodyStart + len);
          continue;
        }
        return { frames, remaining: Buffer.alloc(0), skipBytes: len, skipBodyPeek: true, skipHeader: false, skipHeaderAtBol: false, tail: buf.subarray(bodyStart) };
      }
      if (buf.length < bodyStart + len) break;
      frames.push({ raw: buf.subarray(bodyStart, bodyStart + len).toString('utf8'), framing: 'content-length' });
      buf = buf.subarray(bodyStart + len);
      continue;
    }
    buf = buf.subarray(nlIdx + 1);
    if (nlIdx > MAX_FRAME_BYTES) {
      frames.push({ raw: null, framing: 'ndjson', error: FRAME_TOO_LARGE });
      continue;
    }
    const trimmed = firstLine.trim();
    if (trimmed) frames.push({ raw: trimmed, framing: 'ndjson' });
  }
  return { frames, remaining: buf, skipBytes: 0, skipBodyPeek: false, skipHeader: false, skipHeaderAtBol: false, tail: null };
}

export function formatFrame(payload, framing) {
  const json = JSON.stringify(payload);
  return framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}` : `${json}\n`;
}
