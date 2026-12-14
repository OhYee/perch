// 只按启动关联标识或目标窗格前台 PID 接受唯一会话，工作目录和模型不是归属凭据。
export function matchingNativeSessions(rows, { provider, launchId, pid, expectedResumeId, beforeIds, hasTask, allowTaskId, resumeId }) {
  return rows.filter(row => {
    const id = typeof row?.id === 'string' ? row.id : '';
    const owned = launchId ? row.launchId === launchId : Number.isSafeInteger(pid) && pid > 0 && row.pid === pid;
    const resumed = !expectedResumeId || id === `${provider}:${expectedResumeId}` || resumeId(provider, id) === expectedResumeId;
    return id && owned && resumed && !beforeIds.has(id) && (!hasTask(id) || id === allowTaskId) && row.kind === 'session' && row.send === true;
  });
}

// 仅接受启动回执中的同一代际；缺失或变化时撤销重试许可。
export function observeCloseState(previous, status, pid, generation) {
  if (!previous?.generation || generation !== previous.generation) return { ...previous, status: undefined, pid: undefined, retry: false };
  if (typeof status !== 'string' || status === 'unknown' || !Number.isSafeInteger(pid) || pid <= 0) return { ...previous, retry: false };
  const sameProcess = previous.pid === pid;
  return { ...previous, status, pid, retry: sameProcess && (previous.retry === true || (previous.status !== undefined && previous.status !== status)) };
}

// 只有处理完成且超过空闲阈值的 worker 才可自动回收；未知关闭始终由人工处理。
export function canAutoReap(task, uncertain, busy, now, thresholdMs) {
  if (!task || uncertain || busy || task.state === 'running' || task.unhandled || task.finishedAt === undefined) return false;
  return now - Math.max(task.finishedAt, task.acknowledgedAt ?? 0) >= thresholdMs;
}

// 持有的托管 worker 必须用原始代际关闭；外部显式目标沿用原有接口。
export function managedCloseArgs(id, identity, force, owned) {
  const close = ['close', id, ...(force ? ['--force'] : []), '--json'];
  if (!owned && !identity) return close;
  if (!identity || identity.id !== id || typeof identity.generation !== 'string' || !identity.generation) {
    throw new Error('Managed worker generation is unavailable; inspect the worker before closing. Do not repeat perch op=close (force=true cannot bypass a missing startup generation). Inspect status with perch op=list/history, steer a running worker with perch op=send steer=true, or verify the target process and close it externally.');
  }
  return ['--perch-internal-managed', JSON.stringify(identity), ...close];
}

// 只恢复当前会话最后一条可信格式的岗位记录，已消费记录不会重新注入。
export function pendingNativeRole(branch, sessionId) {
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i], data = entry?.data;
    if (entry?.type !== 'custom' || entry.customType !== 'perch-native-role' || data?.sessionId !== sessionId) continue;
    if (!/^[a-f0-9]{32}$/.test(data.launchId ?? '') || typeof data.role !== 'string' || !data.role || !['pending', 'consumed'].includes(data.state)) return { sessionId, invalid: true };
    return data.state === 'pending' ? { sessionId, launchId: data.launchId, role: data.role } : undefined;
  }
  return undefined;
}

// 在发送终止信号前登记退出监听；超时或缺失退出状态时不确认关闭。
export function waitForChildExit(child, timeoutMs = 2500, startClose) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const exited = () => Number.isInteger(child.exitCode) || (typeof child.signalCode === 'string' && child.signalCode.length > 0);
    const onExit = () => finish(exited());
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
    if (!settled && startClose) {
      try { startClose(); } catch { finish(false); }
    }
    if (!settled && exited()) finish(true);
  });
}

// 仅在子进程退出已确认时返回关闭成功，否则向调用方保留未知状态。
export async function confirmedChildClose(child, startClose, timeoutMs = 2500) {
  return await waitForChildExit(child, timeoutMs, startClose)
    ? { closed: true }
    : { error: 'Claude close outcome is unknown', deliveryUnknown: true };
}
