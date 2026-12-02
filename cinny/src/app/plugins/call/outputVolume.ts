/**
 * Output volume preference x per-person volume of the call (#142).
 *
 * Every remote audio element carries the volume you gave that person (LiveKit sets it when the
 * element is attached, Diddy restores it for a returning person: userVolume.ts). The output
 * volume of Diddy's audio settings used to be written over it on first sight of an element, so
 * the slider of a returning person stood at their remembered level while the real volume was
 * back at the output volume.
 *
 * The output volume is now a factor on top of the person's level, and is not written at all while
 * it is 100 % (the default) and nothing changed. A level the call sets later (the person's slider)
 * is scaled by the output volume as well.
 */

export type OutputVolumeRecord = {
  /** the output volume that is applied to the element now */
  output: number;
  /** the person's own level, without the output factor */
  user: number;
  /** the last value written to element.volume (a different value means the call changed it) */
  written: number;
};

const clamp = (value: number): number => Math.min(1, Math.max(0, value));

export type OutputVolumeStep = {
  record: OutputVolumeRecord;
  /** the value to write to element.volume, or undefined when nothing has to be written */
  write: number | undefined;
};

/**
 * @param record what was applied to this element before (undefined on first sight)
 * @param elementVolume element.volume right now
 * @param outputVolume the output volume preference, 0 to 1
 */
export const nextElementVolume = (
  record: OutputVolumeRecord | undefined,
  elementVolume: number,
  outputVolume: number
): OutputVolumeStep => {
  const output = clamp(outputVolume);
  const current = clamp(elementVolume);
  if (!record) {
    // first sight: the element holds the person's own level, scale it only if needed
    if (output === 1) return { record: { output, user: current, written: current }, write: undefined };
    const target = clamp(current * output);
    return { record: { output, user: current, written: target }, write: target };
  }
  // the call (the person's slider) changed the volume since we wrote it: that is the new level
  const changedByCall = current !== record.written;
  const user = changedByCall ? current : record.user;
  if (output === record.output && !changedByCall) {
    // nothing changed on either side
    return { record, write: undefined };
  }
  // The output volume or the person's level changed: the element plays level x output. Before,
  // a level the call set (for example 0.8) stood unscaled while the output volume was lower.
  const target = clamp(user * output);
  if (output === record.output && target === current) {
    return { record: { output, user, written: current }, write: undefined };
  }
  return { record: { output, user, written: target }, write: target };
};

/*
 * Taking the person's level at its source (S17). Reading element.volume cannot tell a new level
 * apart from the value Diddy wrote: at 50 % output and 80 % for a person the element plays 0.4,
 * and setting the person to 40 % makes the call write 0.4 again. So every call media element gets
 * its own `volume` property: what the call writes is the person's level, the element plays level
 * x output, and reading gives the call its own level back.
 */

type VolumeAccessor = { get: () => number; set: (value: number) => void };

const volumeAccessor = (el: object): VolumeAccessor | undefined => {
  for (let proto = Object.getPrototypeOf(el); proto; proto = Object.getPrototypeOf(proto)) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'volume');
    if (desc) {
      const { get, set } = desc;
      if (!get || !set) return undefined;
      return { get: () => get.call(el) as number, set: (value) => set.call(el, value) };
    }
  }
  return undefined;
};

type HookedVolume = { person: number; native: VolumeAccessor };

const hookedVolumes = new WeakMap<object, HookedVolume>();

/**
 * Installs the volume property on `el` (once). `output` is read at every write of the call.
 * False when the element has no native volume accessor to wrap (then the read-back path in
 * nextElementVolume is used).
 */
export const hookElementVolume = (el: object, output: () => number): boolean => {
  if (hookedVolumes.has(el)) return true;
  const native = volumeAccessor(el);
  if (!native) return false;
  const state: HookedVolume = { person: clamp(native.get()), native };
  try {
    Object.defineProperty(el, 'volume', {
      configurable: true,
      enumerable: true,
      get: () => state.person,
      set: (value: number) => {
        // let the element reject what it always rejected (NaN, not a number)
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          native.set(value);
          return;
        }
        state.person = clamp(value);
        native.set(clamp(state.person * clamp(output())));
      },
    });
  } catch {
    return false;
  }
  hookedVolumes.set(el, state);
  return true;
};

/** The person's level of a hooked element, undefined when it is not hooked. */
export const personVolume = (el: object): number | undefined => hookedVolumes.get(el)?.person;

/** Plays level x output on a hooked element. False when the element is not hooked. */
export const applyHookedVolume = (el: object, outputVolume: number): boolean => {
  const state = hookedVolumes.get(el);
  if (!state) return false;
  const target = clamp(state.person * clamp(outputVolume));
  if (state.native.get() !== target) state.native.set(target);
  return true;
};
