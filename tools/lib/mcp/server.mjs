import path from 'node:path';
import { rpcError } from './tools.mjs';
import {
  BODY_PEEK_LIMIT,
  FRAME_TOO_LARGE,
  HEADED_PREFIX_RE,
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  classifyPostHeaderChunk,
  extractFrames,
  formatFrame,
} from './framing.mjs';
import { handleMcpRequest } from './handlers.mjs';

export function startMcpServer({ defaultRepoDir = process.cwd(), stdin = process.stdin, stdout = process.stdout } = {}) {
  const ctx = { defaultRepoDir: path.resolve(defaultRepoDir || process.cwd()) };
  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  const writeSafe = (response, framing) => {
    if (!response || stdout.destroyed || stdout.writableEnded) return;
    try { stdout.write(formatFrame(response, framing)); } catch { /* ignore closed pipe */ }
  };
  const enqueue = (frame) => {
    queue = queue.then(async () => {
      if (frame.error) return writeSafe(rpcError(null, frame.error.code, frame.error.message), frame.framing);
      if (frame.parseError) return writeSafe(rpcError(null, -32700, `Parse error: ${frame.parseError}`), frame.framing);
      let msg;
      try { msg = JSON.parse(frame.raw); } catch (err) {
        return writeSafe(rpcError(null, -32700, `Parse error: ${err.message}`), frame.framing);
      }
      const response = await handleMcpRequest(msg, ctx);
      if (response) writeSafe(response, frame.framing);
    });
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; stdout.off?.('error', onOutErr); resolve(); } };
    const onOutErr = () => {};
    stdout.on?.('error', onOutErr);

    let skipBytes = 0; // body bytes of a rejected Content-Length frame still to discard
    let skipBodyPeek = false; // distinguish streamed oversized body from a new request with no prior body
    let bodyPeekBuf = Buffer.alloc(0);
    let skipLine = false; // rest of a rejected NDJSON line still to discard
    let skipHeader = false; // rest of a rejected overflowing header block still to discard
    let skipHeaderAtBol = false;
    let skipHeaderLineBuf = Buffer.alloc(0);
    stdin.on('data', (chunk) => {
      let piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      while (piece.length > 0) {
        if (skipHeader) {
          if (!skipHeaderAtBol) {
            const nl = piece.indexOf(0x0a);
            if (nl === -1) return;
            piece = piece.subarray(nl + 1);
            skipHeaderAtBol = true;
            continue;
          }
          const need = 64 - skipHeaderLineBuf.length;
          const take = piece.subarray(0, need);
          piece = piece.subarray(take.length);
          skipHeaderLineBuf = skipHeaderLineBuf.length ? Buffer.concat([skipHeaderLineBuf, take]) : take;
          if (skipHeaderLineBuf[0] === 0x0a) {
            const rest = skipHeaderLineBuf.subarray(1);
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            if (rest.length) piece = piece.length ? Buffer.concat([rest, piece]) : rest;
            continue;
          }
          if (skipHeaderLineBuf[0] === 0x0d) {
            if (skipHeaderLineBuf.length === 1) {
              if (piece.length === 0) return;
              continue;
            }
            if (skipHeaderLineBuf[1] === 0x0a) {
              const rest = skipHeaderLineBuf.subarray(2);
              skipHeaderLineBuf = Buffer.alloc(0);
              skipHeader = false;
              if (rest.length) piece = piece.length ? Buffer.concat([rest, piece]) : rest;
              continue;
            }
          }
          if (skipHeaderLineBuf[0] === 0x7b || skipHeaderLineBuf[0] === 0x5b) {
            piece = piece.length ? Buffer.concat([skipHeaderLineBuf, piece]) : skipHeaderLineBuf;
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            continue;
          }
          const headStr = skipHeaderLineBuf.toString('utf8');
          const nl = skipHeaderLineBuf.indexOf(0x0a);
          if (/^content-length\s*:/i.test(headStr)) {
            piece = piece.length ? Buffer.concat([skipHeaderLineBuf, piece]) : skipHeaderLineBuf;
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            continue;
          }
          if (/^[A-Za-z0-9-]+\s*:/.test(headStr)) {
            if (nl !== -1) {
              const rest = skipHeaderLineBuf.subarray(nl + 1);
              skipHeaderLineBuf = Buffer.alloc(0);
              if (rest.length) piece = piece.length ? Buffer.concat([rest, piece]) : rest;
            } else {
              skipHeaderLineBuf = Buffer.alloc(0);
              skipHeaderAtBol = false;
            }
            continue;
          }
          if (nl !== -1 || skipHeaderLineBuf.length >= 32) {
            piece = piece.length ? Buffer.concat([skipHeaderLineBuf, piece]) : skipHeaderLineBuf;
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            continue;
          }
          if (piece.length === 0) return;
          continue;
        }
        if (skipBytes > 0) {
          if (skipBodyPeek) {
            const room = Math.min(BODY_PEEK_LIMIT - bodyPeekBuf.length, skipBytes);
            const take = piece.subarray(0, room);
            piece = piece.subarray(take.length);
            bodyPeekBuf = bodyPeekBuf.length ? Buffer.concat([bodyPeekBuf, take]) : take;
            const kind = classifyPostHeaderChunk(bodyPeekBuf);
            if (kind === 'need-more') {
              if (piece.length === 0) return;
              continue;
            }
            if (kind === 'new-frame') {
              piece = piece.length ? Buffer.concat([bodyPeekBuf, piece]) : bodyPeekBuf;
              bodyPeekBuf = Buffer.alloc(0);
              skipBodyPeek = false;
              skipBytes = 0;
              continue;
            }
            skipBytes = Math.max(0, skipBytes - bodyPeekBuf.length);
            bodyPeekBuf = Buffer.alloc(0);
            skipBodyPeek = false;
            continue;
          }
          const n = Math.min(skipBytes, piece.length);
          skipBytes -= n;
          piece = piece.subarray(n);
          continue;
        }
        if (skipLine) {
          const nl = piece.indexOf(0x0a);
          if (nl === -1) return;
          skipLine = false;
          piece = piece.subarray(nl + 1);
          continue;
        }
        // Append at most one frame's worth, so concat never exceeds the cap.
        const take = piece.subarray(0, MAX_FRAME_BYTES + MAX_HEADER_BYTES - buffer.length);
        piece = piece.subarray(take.length);
        const extracted = extractFrames(Buffer.concat([buffer, take]));
        buffer = extracted.remaining;
        for (const frame of extracted.frames) enqueue(frame);
        if (extracted.tail?.length) piece = piece.length ? Buffer.concat([extracted.tail, piece]) : extracted.tail;
        if (extracted.skipHeader) {
          skipHeader = true;
          skipHeaderAtBol = extracted.skipHeaderAtBol;
          continue;
        }
        if (extracted.skipBytes > 0) {
          skipBytes = extracted.skipBytes;
          skipBodyPeek = extracted.skipBodyPeek;
          continue;
        }
        const headed = HEADED_PREFIX_RE.test(buffer.subarray(0, 32).toString('utf8'));
        const headerComplete = headed && (buffer.indexOf('\r\n\r\n') !== -1 || buffer.indexOf('\n\n') !== -1);
        if (headed && !headerComplete && buffer.length > MAX_HEADER_BYTES) {
          enqueue({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
          skipHeader = true;
          skipHeaderAtBol = buffer[buffer.length - 1] === 0x0a;
          buffer = Buffer.alloc(0);
          continue;
        }
        if (buffer.length > (headed ? MAX_FRAME_BYTES + MAX_HEADER_BYTES - 1 : MAX_FRAME_BYTES)) {
          enqueue({ raw: null, framing: headed ? 'content-length' : 'ndjson', error: FRAME_TOO_LARGE });
          buffer = Buffer.alloc(0);
          if (headed) {
            skipHeader = true;
            skipHeaderAtBol = false;
          } else {
            skipLine = true;
          }
        }
      }
    });
    stdin.on('end', () => {
      if (skipBodyPeek && bodyPeekBuf.length > 0 && classifyPostHeaderChunk(bodyPeekBuf) === 'new-frame') {
        buffer = buffer.length ? Buffer.concat([buffer, bodyPeekBuf]) : bodyPeekBuf;
      }
      bodyPeekBuf = Buffer.alloc(0);
      skipHeaderLineBuf = Buffer.alloc(0);
      const tail = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (tail) {
        enqueue(HEADED_PREFIX_RE.test(tail)
          ? { raw: null, framing: 'content-length', parseError: 'Incomplete Content-Length frame' }
          : { raw: tail, framing: 'ndjson' });
      }
      queue.finally(finish);
    });
    stdin.on('error', () => queue.finally(finish));
    stdin.resume?.();
  });
}
