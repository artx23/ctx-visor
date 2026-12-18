import type { JsonRpcId } from '../shared/protocol.js';

export type JsonRpcEnvelopeKind = 'request' | 'notification' | 'response' | 'invalid';

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

export function isValidRpcId(val: unknown): val is JsonRpcId {
  return (
    val === null ||
    typeof val === 'string' ||
    (typeof val === 'number' && Number.isFinite(val))
  );
}

export function encodeRpcIdKey(id: JsonRpcId): string {
  if (id === null) {
    return 'null';
  }
  return typeof id === 'number' ? `n:${id}` : `s:${id}`;
}

export function encodeLooseRpcIdKey(id: JsonRpcId): string | undefined {
  if (id === null) {
    return undefined;
  }
  if (typeof id === 'string' && /^-?\d+$/.test(id)) {
    return `n:${id}`;
  }
  if (typeof id === 'number') {
    return `s:${id}`;
  }
  return undefined;
}

export function encodeProgressTokenKey(token: string | number): string {
  return typeof token === 'number' ? `n:${token}` : `s:${token}`;
}

export function classifyJsonRpcEnvelope(msg: unknown): JsonRpcEnvelopeKind {
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0') {
    return 'invalid';
  }

  const hasId = Object.hasOwn(msg, 'id');
  if (hasId && !isValidRpcId(msg.id)) {
    return 'invalid';
  }

  const hasMethod = Object.hasOwn(msg, 'method');
  if (hasMethod) {
    if (typeof msg.method !== 'string' || msg.method.trim().length === 0) {
      return 'invalid';
    }
    if (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) {
      return 'invalid';
    }
    if (!hasId) {
      return 'notification';
    }
    return msg.id === null ? 'invalid' : 'request';
  }

  if (!hasId) {
    return 'invalid';
  }

  const hasResult = Object.hasOwn(msg, 'result');
  const hasError = Object.hasOwn(msg, 'error');
  if (hasResult === hasError) {
    return 'invalid';
  }

  if (hasError) {
    const err = msg.error;
    if (
      !isPlainObject(err) ||
      typeof err.code !== 'number' ||
      !Number.isFinite(err.code) ||
      typeof err.message !== 'string'
    ) {
      return 'invalid';
    }
  }

  return 'response';
}
