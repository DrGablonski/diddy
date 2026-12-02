"""Repeating jobs, like ``nextcord.ext.tasks``::

    from diddybot import tasks

    @bot.loop(minutes=5)                     # starts with the bot
    async def refresh():
        ...

    @bot.loop(time=datetime.time(8, 0))      # every day at 08:00 (local time)
    async def morning():
        await bot.send(ROOM, cards.note("Good morning!"))

    @tasks.loop(seconds=30, count=10)        # your own control: start/stop/restart
    async def poll(): ...
    poll.start()

Inside a :class:`~diddybot.cog.Cog` a loop gets ``self`` and starts when the cog is added.
A failing run is logged (or goes to ``@loop.error``) and the loop keeps running.
"""
from __future__ import annotations

import asyncio
import datetime
import inspect
import logging
import types
from typing import Any, Awaitable, Callable, Iterable, Optional, Union

log = logging.getLogger("diddybot.tasks")

__all__ = ["Loop", "loop", "seconds_until"]

Coro = Callable[..., Awaitable[Any]]
TimeArg = Union[datetime.time, Iterable[datetime.time], None]


def _times(value: TimeArg) -> list[datetime.time]:
    if value is None:
        return []
    if isinstance(value, datetime.time):
        return [value]
    return sorted(value, key=lambda t: (t.hour, t.minute, t.second))


def seconds_until(times: list[datetime.time], now: datetime.datetime) -> float:
    """Seconds from ``now`` to the next of the daily ``times`` (naive times are local)."""
    best: Optional[float] = None
    for t in times:
        base = now.astimezone(t.tzinfo) if t.tzinfo is not None and now.tzinfo is not None else now
        at = base.replace(hour=t.hour, minute=t.minute, second=t.second, microsecond=0)
        if at <= base:
            at += datetime.timedelta(days=1)
        delta = (at - base).total_seconds()
        best = delta if best is None else min(best, delta)
    return best if best is not None else 0.0


class Loop:
    """A repeating job. Create it with :func:`loop`."""

    def __init__(self, coro: Coro, *, seconds: float = 0, minutes: float = 0, hours: float = 0,
                 time: TimeArg = None, count: Optional[int] = None, wait_first: bool = False):
        if not inspect.iscoroutinefunction(coro):
            raise TypeError("a loop needs an async function")
        self.coro = coro
        self.count = count
        self.wait_first = wait_first
        self.current_loop = 0
        self.start_args: tuple = ()
        self._before: Optional[Coro] = None
        self._after: Optional[Coro] = None
        self._error: Optional[Coro] = None
        self._task: Optional[asyncio.Task] = None
        self._stopping = False
        # A cancelled run that is still ending (after_loop included). No new run begins before it
        # is done, whichever way the loop is started again. Cleared once it has really ended.
        self._draining: Optional[asyncio.Task] = None
        # self._task only waits for the draining run and has not begun its own run yet
        self._waiting_old = False
        self._owner: Any = None
        # the run whose after_loop runs right now, and whether an explicit cancel() ends that hook
        self._hooking: Optional[asyncio.Task] = None
        self._abort_hook = False
        self._cache: dict[int, "Loop"] = {}
        self._set_interval(seconds, minutes, hours, time)

    # ------------------------------------------------------------------ setup
    def _set_interval(self, seconds: float, minutes: float, hours: float, time: TimeArg) -> None:
        self.times = _times(time)
        self.interval = seconds + minutes * 60 + hours * 3600
        if self.times and self.interval:
            raise ValueError("use either seconds/minutes/hours or time, not both")
        if not self.times and self.interval <= 0:
            raise ValueError("a loop needs seconds, minutes, hours or time")

    def change_interval(self, *, seconds: float = 0, minutes: float = 0, hours: float = 0,
                        time: TimeArg = None) -> None:
        """Take the new interval from the next wait on."""
        self._set_interval(seconds, minutes, hours, time)

    def before_loop(self, coro: Coro) -> Coro:
        """``async def f()`` once before the first run."""
        self._before = coro
        return coro

    def after_loop(self, coro: Coro) -> Coro:
        """``async def f()`` after the loop ended (stopped, cancelled or ``count`` reached)."""
        self._after = coro
        return coro

    def error(self, coro: Coro) -> Coro:
        """``async def f(exception)`` when a run raised."""
        self._error = coro
        return coro

    def __get__(self, obj: Any, objtype: Any = None) -> "Loop":
        if obj is None:
            return self
        cache = obj.__dict__.setdefault("_diddy_loops", {})
        if id(self) not in cache:
            bound = Loop.__new__(Loop)
            bound.__dict__.update(self.__dict__)
            bound.coro = types.MethodType(self.coro, obj)
            for hook in ("_before", "_after", "_error"):
                fn = getattr(self, hook)
                setattr(bound, hook, types.MethodType(fn, obj) if fn else None)
            bound._task, bound._stopping, bound.current_loop = None, False, 0
            bound._draining, bound._waiting_old = None, False
            bound._hooking, bound._abort_hook = None, False
            bound._owner = obj
            cache[id(self)] = bound
        return cache[id(self)]

    # ------------------------------------------------------------------ control
    def is_running(self) -> bool:
        return self._task is not None and not self._task.done()

    def start(self, *args: Any, **kwargs: Any) -> asyncio.Task:
        """Start the loop in the running event loop. Calling it again does nothing. A run that
        was cancelled or stopped and is still ending gets to finish (``after_loop`` included)
        before the new run begins."""
        if self.is_running() and self._task is not self._draining:
            assert self._task is not None
            return self._task
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            raise RuntimeError("start a loop while the bot runs (@bot.loop, on_start or cog_load)") \
                from None
        old = self._old_run()
        if old is not None:
            return self._start_after(old, args or self.start_args, kwargs)
        self._stopping = False
        self._waiting_old = False
        self.current_loop = 0
        self._task = asyncio.ensure_future(self._run(args or self.start_args, kwargs))
        return self._task

    def stop(self) -> None:
        """Let the current run finish, then end."""
        self._stopping = True
        if self._waiting_old:
            # a start still waiting for the old run has nothing running yet: drop it
            self._drop_pending()
            return
        task = self._task
        if task is not None and not task.done():
            self._draining = task
            if self._sleeping:
                task.cancel()

    def cancel(self) -> None:
        """End now, also in the middle of a run, and also a running ``after_loop`` hook."""
        # An explicit cancel also ends an after_loop that is running (one that waits forever would
        # otherwise keep the task alive, and a later start() would wait for it forever).
        hooking = self._hooking
        if hooking is not None and not hooking.done():
            self._abort_hook = True
            hooking.cancel()
        self._cancel_run()

    def _cancel_run(self) -> None:
        """Cancels the run; a running after_loop is still awaited (restart)."""
        # Also ends the old run when its body catches the CancelledError and returns: otherwise
        # it would loop on with the old arguments and a later start() would wait for it forever.
        self._stopping = True
        if self._waiting_old:
            self._drop_pending()
            return
        task = self._task
        if task is not None and not task.done():
            # it still runs after_loop, which the next start has to wait for
            self._draining = task
            task.cancel()

    def restart(self, *args: Any, **kwargs: Any) -> asyncio.Task:
        """Cancel the running loop and start it again. The new run begins only after the old one
        has ended, ``after_loop`` included, so a hook that closes a shared resource never hits the
        new run."""
        if self._waiting_old:
            # an earlier restart is still waiting for the old run: replace only its pending start
            self._drop_pending()
        elif self._task is not None and not self._task.done():
            # also sets _stopping: ends the old run even if its body swallows the cancel; a running
            # after_loop is waited for, not cut short
            self._cancel_run()
        self._task = None
        return self.start(*args, **kwargs)

    def _old_run(self) -> Optional[asyncio.Task]:
        """The cancelled or stopped run that is still ending, if any."""
        if self._draining is not None and self._draining.done():
            self._draining = None
        return self._draining

    def _start_after(self, old: asyncio.Task, args: tuple, kwargs: dict) -> asyncio.Task:
        self._waiting_old = True
        self._task = asyncio.ensure_future(self._run_after(old, args, kwargs))
        return self._task

    def _drop_pending(self) -> None:
        """Cancel a start that still waits for the old run. The old run keeps its drain."""
        if self._task is not None:
            self._task.cancel()
        self._task = None
        self._waiting_old = False

    @property
    def next_iteration(self) -> Optional[datetime.datetime]:
        return getattr(self, "_next", None)

    _sleeping = False

    # ------------------------------------------------------------------ running
    async def _wait(self) -> None:
        if self.times:
            delay = seconds_until(self.times, datetime.datetime.now().astimezone())
        else:
            delay = self.interval
        self._next = datetime.datetime.now() + datetime.timedelta(seconds=delay)
        self._sleeping = True
        try:
            await asyncio.sleep(delay)
        finally:
            self._sleeping = False

    async def _run_after(self, old: asyncio.Task, args: tuple, kwargs: dict) -> None:
        try:
            # asyncio.wait neither raises the old run's outcome nor cancels it with us
            await asyncio.wait({old})
        finally:
            # a later start may already have replaced this pending one
            if asyncio.current_task() is self._task:
                self._waiting_old = False
        # Only now is the old run really over. A cancelled wait keeps the drain for the next start.
        if self._draining is old:
            self._draining = None
        self._stopping = False
        self.current_loop = 0
        await self._run(args, kwargs)

    async def _run(self, args: tuple, kwargs: dict) -> None:
        try:
            if self._before:
                await self._before()
            first = True
            while not self._stopping:
                if self.times or (first and self.wait_first) or not first:
                    try:
                        await self._wait()
                    except asyncio.CancelledError:
                        if self._stopping:
                            break
                        raise
                first = False
                if self._stopping:
                    break
                try:
                    await self.coro(*args, **kwargs)
                except asyncio.CancelledError:
                    raise
                except Exception as e:  # noqa: BLE001 - the loop must survive a failing run
                    if self._error:
                        await self._error(e)
                    else:
                        log.exception("loop %s failed", getattr(self.coro, "__name__", self.coro))
                self.current_loop += 1
                if self.count is not None and self.current_loop >= self.count:
                    break
        except asyncio.CancelledError:
            pass
        finally:
            if self._after:
                await self._run_after_loop()

    async def _run_after_loop(self) -> None:
        """Runs after_loop to its end when a restart cancels the loop meanwhile: the run counts as
        ended, and the next run may begin, only after it. An explicit cancel() cancels the hook,
        and the run still ends only once the cancelled hook has finished its cleanup."""
        assert self._after is not None
        me = asyncio.current_task()
        self._hooking, self._abort_hook = me, False
        hook = asyncio.ensure_future(self._after())
        try:
            while True:
                try:
                    await asyncio.shield(hook)
                    return
                except asyncio.CancelledError:
                    if hook.done():
                        return
                    if self._abort_hook:
                        # an explicit cancel() ends the hook; its cleanup (finally) still runs to
                        # its end before the run counts as ended and the next one may begin
                        hook.cancel()
                except Exception:  # noqa: BLE001
                    log.exception("after_loop failed")
                    return
        finally:
            if self._hooking is me:
                self._hooking, self._abort_hook = None, False


def loop(*, seconds: float = 0, minutes: float = 0, hours: float = 0, time: TimeArg = None,
         count: Optional[int] = None, wait_first: bool = False) -> Callable[[Coro], Loop]:
    """Decorator for a repeating job (see the module text). ``wait_first=True`` waits one
    interval before the first run (the default runs at once)."""
    def deco(func: Coro) -> Loop:
        return Loop(func, seconds=seconds, minutes=minutes, hours=hours, time=time, count=count,
                    wait_first=wait_first)
    return deco
