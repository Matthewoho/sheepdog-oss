import { createHash } from 'node:crypto';
import { MAX_IPC_REQUEST_BYTES } from '@sheepdog/client';
import { EMPTY_BODY_SHA256, type SignalSkeleton } from '@sheepdog/kernel';
import type { SignalSkeletonBase } from './types.js';

const RPC_ENVELOPE_RESERVE_BYTES = 256;

export interface PreparedSignalBody {
  readonly body: string;
  readonly bodyBytes: number;
  readonly bodyHash: string;
  readonly truncated: boolean;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function makeSignalId(source: string, sourceId: string): string {
  return `${source}:${sourceId}`;
}

export function makeRecordCommandId(signalId: string): string {
  return `sig:${signalId}:rec`;
}

export function makeReviseCommandId(
  signalId: string,
  currentRev: number,
  bodyHash: string,
): string {
  return `sig:${signalId}:rev:${String(currentRev)}:${bodyHash.slice(0, 16)}`;
}

export function makeRedactCommandId(signalId: string): string {
  return `sig:${signalId}:red`;
}

/**
 * Truncates `rawBody` deterministically along Unicode code-point boundaries so the
 * serialized `signal.ingest` NDJSON line is guaranteed <= `MAX_IPC_REQUEST_BYTES`.
 */
export function prepareUpsertBody(
  signalId: string,
  skeletonBase: SignalSkeletonBase,
  rawBody: string,
): PreparedSignalBody {
  const probeCommandJson = JSON.stringify({
    id: makeRecordCommandId(signalId),
    type: 'signal.record',
    actor: 'system',
    payload: {
      skeleton: {
        source: skeletonBase.source,
        sourceId: skeletonBase.sourceId,
        channel: skeletonBase.channel,
        sender: skeletonBase.sender,
        sentAt: skeletonBase.sentAt,
        refs: skeletonBase.refs,
        contentType: skeletonBase.contentType,
        ...(skeletonBase.attachments !== undefined && skeletonBase.attachments.length > 0
          ? { attachments: skeletonBase.attachments }
          : {}),
        signalId,
        bodyHash: '0'.repeat(64),
        bodyBytes: MAX_IPC_REQUEST_BYTES,
      },
    },
  });

  const maxBodyJsonBytes =
    MAX_IPC_REQUEST_BYTES - Buffer.byteLength(probeCommandJson, 'utf8') - RPC_ENVELOPE_RESERVE_BYTES;
  if (maxBodyJsonBytes < 2) {
    throw new Error(
      `Signal skeleton metadata for '${signalId}' leaves no room in ${String(MAX_IPC_REQUEST_BYTES)}-byte IPC frame`,
    );
  }

  if (Buffer.byteLength(JSON.stringify(rawBody), 'utf8') <= maxBodyJsonBytes) {
    if (rawBody.length === 0) {
      return {
        body: '',
        bodyBytes: 0,
        bodyHash: EMPTY_BODY_SHA256,
        truncated: false,
      };
    }
    const rawBuf = Buffer.from(rawBody, 'utf8');
    return {
      body: rawBody,
      bodyBytes: rawBuf.byteLength,
      bodyHash: sha256Hex(rawBuf),
      truncated: false,
    };
  }

  // Cap slice length safely before Array.from so huge strings never allocate huge arrays.
  let sliceLen = Math.min(rawBody.length, maxBodyJsonBytes);
  if (sliceLen > 0 && sliceLen < rawBody.length) {
    const prevUnit = rawBody.charCodeAt(sliceLen - 1);
    if (prevUnit >= 0xd800 && prevUnit <= 0xdbff) {
      sliceLen += 1;
    }
  }
  const codePoints = Array.from(rawBody.slice(0, sliceLen));

  let lo = 0;
  let hi = codePoints.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = codePoints.slice(0, mid).join('');
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBodyJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const truncatedBody = codePoints.slice(0, lo).join('');
  if (truncatedBody.length === 0) {
    return {
      body: '',
      bodyBytes: 0,
      bodyHash: EMPTY_BODY_SHA256,
      truncated: true,
    };
  }
  const truncatedBuf = Buffer.from(truncatedBody, 'utf8');
  return {
    body: truncatedBody,
    bodyBytes: truncatedBuf.byteLength,
    bodyHash: sha256Hex(truncatedBuf),
    truncated: true,
  };
}

export function buildFullSkeleton(
  signalId: string,
  base: SignalSkeletonBase,
  bodyHash: string,
  bodyBytes: number,
): SignalSkeleton {
  return {
    signalId,
    source: base.source,
    sourceId: base.sourceId,
    channel: base.channel,
    sender: base.sender,
    sentAt: base.sentAt,
    refs: base.refs,
    contentType: base.contentType,
    ...(base.attachments !== undefined && base.attachments.length > 0
      ? { attachments: [...base.attachments] }
      : {}),
    bodyHash,
    bodyBytes,
  };
}

export function buildFallbackGoneSkeleton(source: string, sourceId: string): SignalSkeletonBase {
  return {
    source,
    sourceId,
    channel: { id: 'unknown', kind: 'other' },
    sender: { ref: '', kind: 'app' },
    sentAt: 0,
    refs: { mentions: [] },
    contentType: 'other',
  };
}
