import { useCallback, useEffect, useState } from 'react';
import {
  commitAndRemember,
  findShareVolumeVm,
  followShareVolumeVm,
  readShareVolume,
  restoreStreamVolume,
  ShareVolumeState,
  ShareVolumeVm,
  toggleAndRemember,
  watchShareVolume,
} from '../../plugins/call/shareVolume';

const storage = (): Storage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

export type ShareVolume = ShareVolumeState & {
  /** while dragging: changes the volume at once */
  setVolume: (volume: number) => void;
  /** at the end of a drag: the volume "unmute" returns to */
  commit: () => void;
  /** mute for me / back to the last volume */
  toggleMuted: () => void;
};

/**
 * The volume of `userId`'s screen share `shareId` in the call `doc`, from Element Call's own
 * state of that share. A new share gets the volume remembered for that person; changes are
 * remembered. Undefined when Element Call offers no volume for it (your own share, an unknown
 * share, or an Element Call that no longer has the hooks, see shareVolume.ts).
 *
 * The model is looked up again when the call's tiles change and before every use, so a model
 * Element Call re-created for the same share is followed (followShareVolumeVm).
 */
export function useShareVolume(
  doc: Document | null | undefined,
  shareId: string | undefined,
  userId: string | undefined
): ShareVolume | undefined {
  const [vm, setVm] = useState<ShareVolumeVm | undefined>(() => findShareVolumeVm(doc, shareId));
  const [state, setState] = useState<ShareVolumeState | undefined>(() =>
    vm ? readShareVolume(vm) : undefined
  );

  useEffect(() => {
    const first = findShareVolumeVm(doc, shareId);
    setVm(first);
    const Observer = (doc?.defaultView as (Window & typeof globalThis) | null | undefined)
      ?.MutationObserver;
    return followShareVolumeVm(doc, shareId, first, setVm, Observer);
  }, [doc, shareId]);

  useEffect(() => {
    if (!vm) {
      setState(undefined);
      return undefined;
    }
    if (userId) restoreStreamVolume(vm, userId, storage());
    const update = () => setState(readShareVolume(vm));
    update();
    return watchShareVolume(vm, update);
  }, [vm, userId]);

  /** The live model right now; switches over when Element Call made a new one. */
  const live = useCallback((): ShareVolumeVm | undefined => {
    const fresh = findShareVolumeVm(doc, shareId);
    if (fresh !== vm) setVm(fresh);
    return fresh;
  }, [doc, shareId, vm]);

  const setVolume = useCallback((volume: number) => live()?.adjustPlaybackVolume(volume), [live]);
  const commit = useCallback(() => {
    const model = live();
    if (!model) return;
    if (userId) commitAndRemember(model, userId, storage());
    else model.commitPlaybackVolume();
  }, [live, userId]);
  const toggleMuted = useCallback(() => {
    const model = live();
    if (!model) return;
    if (userId) toggleAndRemember(model, userId, storage());
    else model.togglePlaybackMuted();
  }, [live, userId]);

  if (!vm || !state) return undefined;
  return { ...state, setVolume, commit, toggleMuted };
}
