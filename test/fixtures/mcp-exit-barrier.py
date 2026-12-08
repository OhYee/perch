"""Linux-only synthetic exit barrier; never used by production code."""
import ctypes
import json
import os
import select
import signal
import sys
import time

libc = ctypes.CDLL(None, use_errno=True)


def checked(result):
    # 系统调用失败即报告夹具错误，不把环境失败当作回归红态。
    if result == -1:
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
    return result


def emit(**data):
    # 每个消息对应一个真实内核事件或显式握手。
    print(json.dumps(data), flush=True)


def trace():
    # 1. 只附加本次创建的 helper；2. 在退出事件处握手；3. 放行并确认终止。
    pid = int(sys.stdin.readline())
    fd = os.pidfd_open(pid)
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    checked(libc.ptrace(0x4206, pid, 0, 0x40))  # SEIZE, O_TRACEEXIT
    emit(event="attached")
    term_at = None
    while True:
        _, status = os.waitpid(pid, 0)
        if not os.WIFSTOPPED(status):
            raise RuntimeError("helper exited without the required exit barrier")
        if status >> 16 == 6:  # PTRACE_EVENT_EXIT
            emit(event="exit-held", grace=time.monotonic() - term_at if term_at else None)
            if sys.stdin.readline().strip() != "probe":
                raise RuntimeError("missing post-guardian probe")
            emit(event="probe", helperTerminal=bool(poll.poll(0)))
            if sys.stdin.readline().strip() != "release":
                raise RuntimeError("missing release")
            checked(libc.ptrace(7, pid, 0, 0))  # CONT
            _, status = os.waitpid(pid, 0)
            emit(event="terminal", helperTerminal=bool(poll.poll(0)),
                 signal=os.WTERMSIG(status) if os.WIFSIGNALED(status) else None)
            os.close(fd)
            return
        sig = os.WSTOPSIG(status)
        if sig == signal.SIGTERM:
            term_at = time.monotonic()
        checked(libc.ptrace(7, pid, 0, sig))


if sys.argv[1] == "helper":
    # 只授权本测试 tracer PID，不放开 ptrace 系统策略。
    checked(libc.prctl(0x59616D61, int(sys.argv[2]), 0, 0, 0))
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open(sys.argv[3], "w") as marker:
        json.dump(os.getpid(), marker)
    while True:
        signal.pause()
else:
    trace()
