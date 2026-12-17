import { historyManaged, listManaged, lookupBridge, ownerRecord, send as sendManaged, waitIdle as waitIdleManaged } from './agy-managed.mjs';
import { historyNative, isManagedAcp, listNative, sendNative, waitNative } from './agy-native.mjs';

export { close, lookupBridge, resume, savedSession, start } from './agy-managed.mjs';
export { confirmNativeTui, inputNative, lookupExitedNative, lookupNative, recordNativeHook, recordNativeStatus } from './agy-native.mjs';

export async function list() {
  const [managed, native] = await Promise.all([listManaged(), listNative()]);
  const external = [];
  for (const row of native) {
    let owned = false;
    if (row._nativeSource === 'acp') {
      for (const worker of managed) {
        const owner = await ownerRecord(worker.id).catch(() => null);
        if (!owner || owner.generation !== worker._generation || !await isManagedAcp(row, worker.pid, owner.group)) continue;
        const live = await lookupBridge(worker.id).catch(() => null);
        if (live?._generation === worker._generation && live.pid === worker.pid) { owned = true; break; }
      }
    }
    if (!owned) external.push(row);
  }
  return [...managed, ...external];
}

export function history(session, limit) {
  return session._agy === 'managed' ? historyManaged(session, limit) : historyNative(session, limit);
}

export function send(session, text, options) {
  if (options?.steer === true && session?._agy !== 'managed') return Promise.reject(new Error('AGY --steer is available only for managed sessions'));
  return session._agy === 'managed' ? sendManaged(session, text, options) : sendNative(session, text, options);
}

export function waitIdle(session, timeoutMs) {
  return session._agy === 'managed' ? waitIdleManaged(session, timeoutMs) : waitNative(session, timeoutMs);
}
