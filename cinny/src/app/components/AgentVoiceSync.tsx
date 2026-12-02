/**
 * Wires "talking to an agent" (#57) to the page, the desktop shell and the running call:
 * reads the hotkey, mutes / deafens the running call and tells the other call members.
 * Logic lives in plugins/agentVoice/ (hotkey.ts, session.ts, remote.ts).
 */
import { useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { ClientEvent, ClientEventHandlerMap, MatrixClient } from 'matrix-js-sdk';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSession';
import { useMatrixClient } from '../hooks/useMatrixClient';
import { callEmbedAtom } from '../state/callEmbed';
import { CallEmbed } from '../plugins/call';
import {
  setGlobalHotkeyInfo,
  setOwnAgentTalking,
  setRemoteAgentTalking,
  useAgentVoicePrefs,
  getAgentVoicePrefs,
} from '../state/agentVoice';
import {
  canReadNatively,
  HotkeyGate,
  isWindowsAgentVoiceChord,
  matchesPress,
  matchesRelease,
  parseGlobalHotkeyInfo,
  windowsAgentVoiceChord,
} from '../plugins/agentVoice/hotkey';
import { AgentMic, AgentVoiceSession } from '../plugins/agentVoice/session';
import {
  AGENT_VOICE_EVENT,
  AgentVoicePayload,
  parseAgentPayload,
  parseNativeState,
  RemoteAgentVoices,
} from '../plugins/agentVoice/remote';
import { canInvoke, invoke } from '../plugins/tauri';
import { diag } from '../plugins/diagnostics';
import { isMacOS, isWindows } from '../utils/user-agent';

const NATIVE_POLL_MS = 60;
const PRUNE_MS = 15_000;

const micOf = new WeakMap<CallEmbed, AgentMic>();
/** One stable microphone object per call, so a session never unmutes a different call. */
const callMic = (embed: CallEmbed): AgentMic => {
  let mic = micOf.get(embed);
  if (!mic) {
    mic = {
      // What Diddy asked for, not the page's echo: a session that ends before the echo of its own
      // mute must still see the microphone as off and switch it on again.
      isLive: () => embed.control.wantedMicrophone,
      // what the call confirmed: a failed mute request leaves the microphone open (S2)
      isOpen: () => embed.control.microphone,
      // absolute and silent: a toggle would read the echo, and a tone would end up in the dictation
      setLive: (live) => {
        embed.control.setMicrophone(live);
      },
      isDeafened: () => !embed.control.sound,
      // no automatic re-enable (a microphone restart) while you talk to the agent (R1)
      hold: (held) => embed.control.holdMicrophone(held),
      setDeafened: (deafened) => {
        if (embed.control.sound === deafened) embed.control.toggleSound(true);
      },
    };
    micOf.set(embed, mic);
  }
  return mic;
};

const sendState = (mx: MatrixClient, embed: CallEmbed, active: boolean) => {
  const ownId = mx.getSafeUserId();
  const payload: AgentVoicePayload = { room_id: embed.roomId, active, ts: Date.now() };
  const contentMap = new Map<string, Map<string, Record<string, unknown>>>();
  mx.matrixRTC.getRoomSession(embed.room).memberships.forEach((m) => {
    if (!m.sender || m.sender === ownId || !m.deviceId) return;
    const devices = contentMap.get(m.sender) ?? new Map<string, Record<string, unknown>>();
    devices.set(m.deviceId, payload);
    contentMap.set(m.sender, devices);
  });
  if (contentMap.size === 0) return;
  mx.sendToDevice(AGENT_VOICE_EVENT, contentMap).catch(() => {
    // purely informative; the next change sends again
  });
};

export function AgentVoiceSync() {
  const mx = useMatrixClient();
  const callEmbed = useAtomValue(callEmbedAtom);
  const prefs = useAgentVoicePrefs();

  const embedRef = useRef(callEmbed);
  embedRef.current = callEmbed;
  const mxRef = useRef(mx);
  mxRef.current = mx;
  /** the call we told that we talk to an agent (it hears the end too, even if sharing was turned off) */
  const toldRef = useRef<CallEmbed>();

  const sessionRef = useRef<AgentVoiceSession>();
  if (!sessionRef.current) {
    sessionRef.current = new AgentVoiceSession({
      timers: {
        set: (run, ms) => window.setTimeout(run, ms),
        clear: (id) => window.clearTimeout(id),
      },
      getMic: () => {
        const embed = embedRef.current;
        return embed?.joined ? callMic(embed) : undefined;
      },
      muteMode: () => getAgentVoicePrefs().muteMode,
      onActiveChange: (active) => {
        setOwnAgentTalking(active);
        diag(`agentVoice: ${active ? 'started' : 'ended'}`);
        const embed = embedRef.current;
        if (active && embed?.joined && getAgentVoicePrefs().share) {
          sendState(mxRef.current, embed, true);
          toldRef.current = embed;
        } else if (!active && toldRef.current) {
          if (toldRef.current === embed && embed.joined) sendState(mxRef.current, embed, false);
          toldRef.current = undefined;
        }
      },
    });
  }
  const session = sessionRef.current;

  useEffect(() => () => session.reset(), [session]);

  // --- own hotkey: in the page, and from the system through the desktop app --------------------
  const { enabled, hotkey, mode, global } = prefs;
  useEffect(() => {
    if (!enabled) return undefined;
    const gate = new HotkeyGate(mode);
    const apply = () => session.set('hotkey', gate.active);
    const windowsChord = isWindows() && isWindowsAgentVoiceChord(hotkey);
    let lastKey: boolean | null = null;
    let leftWinDown = false;

    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.code === 'MetaLeft') leftWinDown = true;
      if (windowsChord && global && lastKey !== null) return;
      const pressed = windowsChord
        ? windowsAgentVoiceChord(evt, leftWinDown)
        : matchesPress(hotkey, evt);
      if (pressed) {
        gate.setPageKey(true);
        apply();
      }
    };
    const onKeyUp = (evt: KeyboardEvent) => {
      if (evt.code === 'MetaLeft') leftWinDown = false;
      const released = matchesRelease(hotkey, evt) || (windowsChord && !evt.ctrlKey);
      if (released) {
        gate.setPageKey(false);
        apply();
      }
    };
    // a key-up while another window has focus never reaches the page
    const onBlur = () => {
      leftWinDown = false;
      gate.releasePageKey();
      apply();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);

    let stopped = false;
    let timer: number | undefined;
    let lastTrigger = false;
    const nativeKey = canReadNatively(hotkey) ? hotkey?.code ?? '' : '';
    // The shell answers agent_voice_wait only when something changed (or after 25 s); an older shell
    // without it is asked with agent_voice_state every NATIVE_POLL_MS instead.
    let canWait = true;
    const poll = async () => {
      try {
        let raw: unknown;
        if (canWait) {
          try {
            raw = await invoke('agent_voice_wait', {
              key: nativeKey,
              lastKey,
              lastTrigger,
              timeoutMs: 25000,
            });
          } catch {
            canWait = false;
          }
        }
        if (!canWait) raw = await invoke('agent_voice_state', { key: nativeKey });
        const state = parseNativeState(raw);
        if (stopped || !state) return;
        if (state.key !== lastKey) {
          gate.setNativeKey(state.key ?? false);
          if (windowsChord && state.key !== null) gate.releasePageKey();
          apply();
        }
        lastKey = state.key;
        // only edges count: after the safety timeout a stuck "start" must not restart it
        if (state.trigger !== lastTrigger) session.set('trigger', state.trigger);
        lastTrigger = state.trigger;
      } catch (error) {
        // an older desktop app without the command: page hotkey only
        diag(`agentVoice: native state unavailable: ${String(error)}`);
        return;
      }
      if (stopped) return;
      if (canWait) void poll();
      else timer = window.setTimeout(poll, NATIVE_POLL_MS);
    };
    if (canInvoke()) poll();

    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      session.reset();
    };
  }, [enabled, global, hotkey, mode, session]);

  // --- Linux desktop app: ask the shell to read the hotkey system-wide (#135) -------------------
  const globalWanted = enabled && prefs.global && !!hotkey;
  const hotkeyJson = JSON.stringify(hotkey ?? null);
  useEffect(() => {
    if (!canInvoke() || isMacOS()) return undefined;
    let cancelled = false;
    const bind = async (value: unknown) => {
      try {
        const info = parseGlobalHotkeyInfo(await invoke('agent_voice_bind', { hotkey: value }));
        if (!cancelled) setGlobalHotkeyInfo(info);
      } catch (error) {
        // an older Linux app without the command: the page hotkey and the CLI still work
        diag(`agentVoice: global hotkey unavailable: ${String(error)}`);
        if (!cancelled) setGlobalHotkeyInfo(undefined);
      }
    };
    if (globalWanted) bind(JSON.parse(hotkeyJson));
    else setGlobalHotkeyInfo(undefined);
    return () => {
      cancelled = true;
      if (globalWanted) {
        invoke('agent_voice_bind', { hotkey: null }).catch(() => undefined);
      }
    };
  }, [globalWanted, hotkeyJson]);

  // --- the others in the call ------------------------------------------------------------------
  useEffect(() => {
    if (!callEmbed) {
      setRemoteAgentTalking([]);
      return undefined;
    }
    const remote = new RemoteAgentVoices(() => Date.now());
    const rtc = mx.matrixRTC.getRoomSession(callEmbed.room);
    const members = () => new Set(rtc.memberships.map((m) => m.sender).filter(Boolean) as string[]);
    const publish = () => setRemoteAgentTalking(remote.users());

    const onMessage: ClientEventHandlerMap[ClientEvent.ReceivedToDeviceMessage] = ({ message }) => {
      if (message.type !== AGENT_VOICE_EVENT || message.sender === mx.getUserId()) return;
      const payload = parseAgentPayload(message.content);
      if (!payload || !members().has(message.sender)) return;
      if (remote.receive(message.sender, payload, callEmbed.roomId)) publish();
    };
    const onMembers = () => {
      if (remote.prune(members())) publish();
      // late joiners learn that you are still talking to the agent
      if (session.isActive && callEmbed.joined && getAgentVoicePrefs().share) {
        sendState(mx, callEmbed, true);
      }
    };
    const pruneTimer = window.setInterval(() => {
      if (remote.prune(members())) publish();
    }, PRUNE_MS);

    mx.on(ClientEvent.ReceivedToDeviceMessage, onMessage);
    rtc.on(MatrixRTCSessionEvent.MembershipsChanged, onMembers);
    return () => {
      mx.removeListener(ClientEvent.ReceivedToDeviceMessage, onMessage);
      rtc.removeListener(MatrixRTCSessionEvent.MembershipsChanged, onMembers);
      window.clearInterval(pruneTimer);
      remote.clear();
      setRemoteAgentTalking([]);
    };
  }, [mx, callEmbed, session]);

  return null;
}
