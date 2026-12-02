/**
 * Full mute ("deafen") must hold until you lift it yourself (#225). Two ways undid it unnoticed:
 * the call page reporting the microphone as on (for example when a stream starts), which counted
 * as "you unmuted, so un-deafen", and the call resetting `muted` on an audio element that Diddy
 * had muted only once. These decisions are kept here so they can be tested.
 */

/** What to do with an audio element of the call when the output state is applied. */
export type AudioMuteStep = {
  /** the deafen state now applied to the element */
  applied: boolean;
  /** the value to write to `muted`, or undefined to leave it */
  muted?: boolean;
};

/**
 * Deafened: always muted, also when something unmuted it since. Not deafened: only unmute what
 * Diddy muted for the deafen; a first sight keeps whatever the call set (per-user mute, #38).
 */
export const audioMuteStep = (
  deafened: boolean,
  appliedBefore: boolean | undefined,
  currentlyMuted: boolean
): AudioMuteStep => {
  if (deafened) return currentlyMuted ? { applied: true } : { applied: true, muted: true };
  if (appliedBefore === true) return { applied: false, muted: false };
  return { applied: false };
};

/** How a microphone state reported by the call page is taken. */
export type PageMicDecision =
  /** take the reported state as it is */
  | 'accept'
  /** you turned the microphone on while deafened: lift the deafen too (like Discord) */
  | 'undeafen'
  /** the page turned the microphone on by itself while you are deafened: switch it off again */
  | 'remute';

/**
 * `requestedOn` is the microphone state Diddy last asked the page for (undefined: never asked).
 * Only a microphone you asked for lifts the deafen; one the page switched on by itself is muted.
 */
export const pageMicDecision = (
  deafened: boolean,
  reportedOn: boolean | undefined,
  requestedOn: boolean | undefined
): PageMicDecision => {
  if (!deafened || reportedOn !== true) return 'accept';
  return requestedOn === true ? 'undeafen' : 'remute';
};

/** What a microphone restart (off, wait, on) sees before it switches the microphone on again. */
export type RestartCheck = {
  /** the call ended in between */
  disposed: boolean;
  /** sound is on (not deafened) */
  sound: boolean;
  /** agent voice holds the microphone (talking to the agent) */
  held?: boolean;
  /** your own microphone wish (a restart's temporary off never changes it) */
  wanted?: boolean;
  /** media state requests sent since the restart switched the microphone off */
  requestsSince: number;
};

/**
 * Why a microphone restart must not switch the microphone on again, or undefined when it may.
 * Re-enabling after a deafen would be taken as your own unmute and lift the full mute; after any
 * other request (mute key, push-to-talk, agent voice) it would override that newer wish.
 */
export const restartAbortReason = (check: RestartCheck): string | undefined => {
  if (check.disposed) return 'the call ended';
  if (!check.sound) return 'fully muted in between';
  if (check.held) return 'agent voice holds the microphone';
  if (check.wanted === false) return 'you muted the microphone in between';
  if (check.requestsSince > 0) return 'the microphone was switched in between';
  return undefined;
};
