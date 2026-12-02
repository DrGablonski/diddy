/**
 * Soundboard keyboard shortcuts (plugins/call/soundboardHotkeys.ts): plays / stops a clip when its
 * shortcut is pressed, but only while you are in a call. In the window (also while the call
 * iframe has the focus) and, with "also in the background" on, system-wide through the desktop
 * shell. Outside a call nothing is listened to or bound, so the keys stay free.
 */
import { useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { soundboard, useSoundboard } from '../plugins/call/soundboard';
import {
  acceptNativePress,
  globalBindings,
  parseBindInfo,
  parseWaitAnswer,
  pickHotkeyClip,
  isEditableTarget,
  clashesWithAgentHotkey,
  nativeHandledClips,
  parseHotkeyString,
  playableNativePresses,
  typingFlags,
} from '../plugins/call/soundboardHotkeys';
import { callEmbedAtom } from '../state/callEmbed';
import { canInvoke, invoke } from '../plugins/tauri';
import { diag } from '../plugins/diagnostics';
import { isMacOS } from '../utils/user-agent';
import { getAgentVoicePrefs, useAgentVoicePrefs } from '../state/agentVoice';

type Props = { joined: boolean };

/** A text field of this window has the focus (the chat editor, a search field ...). */
const editingInDocument = (doc: Document): boolean => {
  if (!doc.hasFocus()) return false;
  const el = doc.activeElement as HTMLElement | null;
  return isEditableTarget(el) || !!el?.closest?.('[contenteditable="true"]');
};

export function SoundboardHotkeysSync({ joined }: Props) {
  const callEmbed = useAtomValue(callEmbedAtom);
  const { hotkeys, hotkeysGlobal, clips } = useSoundboard();
  const agentPrefs = useAgentVoicePrefs();
  const active = joined && !!callEmbed;
  const order = clips.map((c) => c.id).join('\n');
  const hotkeysJson = JSON.stringify(hotkeys);
  const iframeRef = useRef<HTMLIFrameElement>();
  iframeRef.current = callEmbed?.iframe;
  /** clips whose keys the desktop shell handles; the keydown path leaves them alone (S10) */
  const shellClips = useRef<Set<string>>(new Set());

  // --- in the window -----------------------------------------------------------------------
  useEffect(() => {
    if (!active || Object.keys(hotkeys).length === 0) return undefined;
    const mac = isMacOS();
    const onKeyDown = (evt: KeyboardEvent) => {
      // a shortcut is being recorded in the soundboard menu: that key must not play anything
      if (soundboard.isRecordingHotkey()) return;
      const target = evt.target as HTMLElement | null;
      const id = pickHotkeyClip(
        hotkeys,
        {
          code: evt.code,
          ctrlKey: evt.ctrlKey,
          altKey: evt.altKey,
          shiftKey: evt.shiftKey,
          metaKey: evt.metaKey,
          repeat: evt.repeat,
          altGraph: evt.getModifierState?.('AltGraph'),
        },
        { editable: isEditableTarget(target) || !!target?.closest?.('[contenteditable="true"]'), mac }
      );
      if (!id || !soundboard.hasClip(id)) return;
      if (shellClips.current.has(id)) {
        // The shell plays it in the window that owns the key (or takes the key itself): one
        // call, even when another window in a call is focused and shares the key.
        evt.preventDefault();
        evt.stopPropagation();
        return;
      }
      const agent = getAgentVoicePrefs();
      const assigned = parseHotkeyString(hotkeys[id]);
      if (assigned && agent.enabled && clashesWithAgentHotkey(assigned, agent.hotkey)) return;
      evt.preventDefault();
      evt.stopPropagation();
      soundboard.toggle(id).catch(() => undefined);
    };
    const targets: Window[] = [window];
    let frameWindow: Window | null | undefined;
    try {
      frameWindow = iframeRef.current?.contentWindow;
      // same origin as the page; a cross-origin frame throws on access
      if (frameWindow && frameWindow.document) targets.push(frameWindow);
    } catch {
      // the call frame cannot be reached: the page shortcuts still work
    }
    targets.forEach((w) => w.addEventListener('keydown', onKeyDown, true));
    return () => targets.forEach((w) => w.removeEventListener('keydown', onKeyDown, true));
  }, [active, hotkeys]);

  // --- typing guard for the macOS shell (R6) ------------------------------------------------
  // The macOS shell reads the key state without taking the key, so a text field would type
  // Option + 1 ("¡") while the shell plays the clip. Every window tells the shell whether one of
  // its text fields has the focus, also outside a call (another window may own the key).
  useEffect(() => {
    if (!isMacOS() || !canInvoke()) return undefined;
    let reported: boolean | undefined;
    let timer: number | undefined;
    const report = () => {
      window.clearTimeout(timer);
      // focusout comes before the next element has the focus: look once it moved
      timer = window.setTimeout(() => {
        const editing = editingInDocument(document);
        if (editing === reported) return;
        reported = editing;
        invoke('soundboard_hotkeys_editing', { editing }).catch(() => undefined);
      }, 0);
    };
    document.addEventListener('focusin', report, true);
    document.addEventListener('focusout', report, true);
    window.addEventListener('focus', report);
    window.addEventListener('blur', report);
    report();
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('focusin', report, true);
      document.removeEventListener('focusout', report, true);
      window.removeEventListener('focus', report);
      window.removeEventListener('blur', report);
      if (reported) invoke('soundboard_hotkeys_editing', { editing: false }).catch(() => undefined);
    };
  }, []);

  // --- system-wide, desktop shell ----------------------------------------------------------
  useEffect(() => {
    if (!active || !hotkeysGlobal || !canInvoke()) return undefined;
    const bindings = globalBindings(
      JSON.parse(hotkeysJson) as Record<string, string>,
      order ? order.split('\n') : [],
      agentPrefs.enabled ? agentPrefs.hotkey : undefined
    );
    if (bindings.length === 0) return undefined;
    let stopped = false;
    const typing = typingFlags(bindings, isMacOS());
    const run = async () => {
      try {
        const info = parseBindInfo(
          await invoke('soundboard_hotkeys_bind', {
            hotkeys: bindings.map((b) => b.hotkey),
            typing,
          })
        );
        if (!info || stopped) return;
        diag(`soundboard: global shortcuts via ${info.path}${info.reason ? ` (${info.reason})` : ''}`);
        if (info.path === 'window') return;
        shellClips.current = nativeHandledClips(bindings, info);
        const poll = async (after: number): Promise<void> => {
          if (stopped) return;
          const answer = parseWaitAnswer(
            await invoke('soundboard_hotkeys_wait', { after, timeoutMs: 25000 })
          );
          if (!answer || answer.generation !== info.generation || stopped) return;
          // another window may have taken a shared key, or let it go (macOS shell)
          if (answer.bound) shellClips.current = nativeHandledClips(bindings, info, answer.bound);
          if (!soundboard.isRecordingHotkey() && acceptNativePress(info, document.hasFocus())) {
            const editingHere = editingInDocument(document);
            playableNativePresses(answer.presses, typing, editingHere).forEach((index) => {
              const binding = bindings[index];
              if (binding && soundboard.hasClip(binding.id)) {
                soundboard.toggle(binding.id).catch(() => undefined);
              }
            });
          }
          window.setTimeout(() => { poll(answer.seq).catch(() => undefined); }, 0);
        };
        await poll(info.seq);
      } catch (error) {
        // an older desktop app without the commands: the window shortcuts still work
        shellClips.current = new Set();
        diag(`soundboard: global shortcuts unavailable: ${String(error)}`);
      }
    };
    run();
    return () => {
      stopped = true;
      shellClips.current = new Set();
      // The shells keep the bindings per window: this clears only this window's shortcuts.
      invoke('soundboard_hotkeys_bind', { hotkeys: [] }).catch(() => undefined);
    };
  }, [active, hotkeysGlobal, hotkeysJson, order, agentPrefs.enabled, agentPrefs.hotkey]);

  return null;
}
