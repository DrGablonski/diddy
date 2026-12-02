import React, { useCallback, useState } from 'react';
import { Button, color, Switch, Text } from 'folds';
import { InsetGroup, InsetRow, InsetSection, SegmentedControl } from '../inset-list';
import {
  updateAgentVoicePrefs,
  useAgentVoicePrefs,
  useGlobalHotkeyInfo,
} from '../../../state/agentVoice';
import {
  AgentHotkeyMode,
  canReadNatively,
  FN_KEY,
  formatHotkey,
  globalHotkeyReach,
  hotkeysClash,
  isWindowsAgentVoiceChord,
} from '../../../plugins/agentVoice/hotkey';
import { HotkeyRecorder } from './HotkeyRecorder';
import { usePushToTalkPrefs } from '../../../state/pushToTalk';
import { AgentMuteMode } from '../../../plugins/agentVoice/session';
import { isMacOS, isWindows } from '../../../utils/user-agent';
import { canInvoke } from '../../../plugins/tauri';
import { useTranslation } from 'react-i18next';
import { translate } from '../../../i18n';

const MODES: { value: AgentHotkeyMode; label: string }[] = [
  {
    value: 'hold',
    get label() {
      return translate('settings.agentVoice.hold');
    },
  },
  {
    value: 'toggle',
    get label() {
      return translate('settings.agentVoice.pressToStartStop');
    },
  },
];

const MUTE_MODES: { value: AgentMuteMode; label: string }[] = [
  {
    value: 'off',
    get label() {
      return translate('settings.agentVoice.off');
    },
  },
  {
    value: 'mute',
    get label() {
      return translate('settings.agentVoice.mute');
    },
  },
  {
    value: 'full',
    get label() {
      return translate('settings.agentVoice.fullMute');
    },
  },
];

const MUTE_MODE_HINTS: Record<AgentMuteMode, string> = {
  get off() {
    return translate('settings.agentVoice.theCallStaysAs');
  },
  get mute() {
    return translate('settings.agentVoice.mutesYourMicrophoneWhile');
  },
  get full() {
    return translate('settings.agentVoice.mutesYourMicrophoneAnd');
  },
};

export function AgentVoiceSettings() {
  const { t } = useTranslation();
  const prefs = useAgentVoicePrefs();
  const [recording, setRecording] = useState(false);
  const stopRecording = useCallback(() => setRecording(false), []);
  const mac = isMacOS();
  const windows = isWindows();
  const chord = windows && isWindowsAgentVoiceChord(prefs.hotkey);
  const desktop = canInvoke();
  const fnPossible = mac && desktop;
  const linuxDesktop = desktop && !mac;
  const globalInfo = useGlobalHotkeyInfo();
  const ptt = usePushToTalkPrefs();
  const clash = ptt.mode === 'ptt' && hotkeysClash(prefs.hotkey, ptt.hotkey);

  let reach = t('settings.agentVoice.onlyWhileTheDiddy');
  if (desktop && mac && canReadNatively(prefs.hotkey)) {
    reach = t('settings.agentVoice.alsoWhileDiddyIs');
  } else if (prefs.hotkey?.code === FN_KEY && !fnPossible) {
    reach = t('settings.agentVoice.fnGlobeCanOnly');
  } else if (linuxDesktop && prefs.global) {
    reach = globalHotkeyReach(globalInfo);
  }

  return (
    <InsetSection
      title={t('settings.agentVoice.talkingToAnAgent')}
      footer={
        <>
          {t('settings.agentVoice.worksWithAnyDictation')}
          {desktop && (
            <>
              {' '}
              {t('settings.agentVoice.otherSetupsCanTell')} <code>diddy --agent-voice start</code>,{' '}
              <code>stop</code> {t('settings.agentVoice.or')} <code>toggle</code>
              {mac && (
                <>
                  {' '}
                  {t('settings.agentVoice.onMacos')}{' '}
                  <code>/Applications/Diddy.app/Contents/MacOS/diddy</code>)
                </>
              )}
              .
            </>
          )}
        </>
      }
    >
      <InsetGroup>
        <InsetRow
          title={t('settings.agentVoice.detectDictationHotkey')}
          description={t('settings.agentVoice.whileYouHoldThe')}
          after={
            <Switch
              variant="Primary"
              value={prefs.enabled}
              onChange={(enabled) => updateAgentVoicePrefs({ enabled })}
            />
          }
        />
        {prefs.enabled && (
          <>
            <InsetRow
              title={t('settings.agentVoice.hotkey')}
              description={
                recording ? (
                  t('settings.agentVoice.pressTheKeyNow')
                ) : (
                  <>
                    {reach}
                    {clash && (
                      <Text as="span" size="T200" style={{ color: color.Critical.Main }}>
                        {' '}
                        Push to talk uses the same key: pick another one for one of them.
                      </Text>
                    )}
                  </>
                )
              }
              after={
                <>
                  {fnPossible && !recording && (
                    <Button
                      size="300"
                      variant="Secondary"
                      fill="Soft"
                      radii="300"
                      onClick={() =>
                        updateAgentVoicePrefs({
                          hotkey: {
                            code: FN_KEY,
                            ctrl: false,
                            alt: false,
                            shift: false,
                            meta: false,
                          },
                        })
                      }
                    >
                      <Text size="B300">{t('settings.agentVoice.useFnGlobe')}</Text>
                    </Button>
                  )}
                  <Button
                    size="300"
                    variant={recording ? 'Primary' : 'Secondary'}
                    fill="Soft"
                    radii="300"
                    onClick={() => setRecording((r) => !r)}
                  >
                    <Text size="B300">
                      {recording
                        ? t('settings.agentVoice.pressAKey')
                        : chord ? 'Ctrl + Left Win' : formatHotkey(prefs.hotkey, mac)}
                    </Text>
                  </Button>
                  {recording && (
                    <HotkeyRecorder
                      allowWindowsChord={windows}
                      onRecord={(hotkey) => updateAgentVoicePrefs({ hotkey })}
                      onDone={stopRecording}
                    />
                  )}
                </>
              }
            />
            {linuxDesktop && (
              <InsetRow
                title={t('settings.agentVoice.alsoInTheBackground')}
                description={chord
                  ? t('settings.agentVoice.sharedWindowsShortcut')
                  : t('settings.agentVoice.reservesTheKeyFor')}
                after={
                  <Switch
                    variant="Primary"
                    value={prefs.global}
                    onChange={(global) => updateAgentVoicePrefs({ global })}
                  />
                }
              />
            )}
            <InsetRow
              title={t('settings.agentVoice.hotkeyWorksLike')}
              after={
                <SegmentedControl<AgentHotkeyMode>
                  aria-label={t('settings.agentVoice.hotkeyMode')}
                  options={MODES}
                  value={prefs.mode}
                  onChange={(mode) => updateAgentVoicePrefs({ mode })}
                />
              }
            />
            <InsetRow
              title={t('settings.agentVoice.muteInTheCall')}
              description={MUTE_MODE_HINTS[prefs.muteMode]}
              after={
                <SegmentedControl<AgentMuteMode>
                  aria-label={t('settings.agentVoice.muteInTheCall')}
                  options={MUTE_MODES}
                  value={prefs.muteMode}
                  onChange={(muteMode) => updateAgentVoicePrefs({ muteMode })}
                />
              }
            />
            <InsetRow
              title={t('settings.agentVoice.showTheOthersIn')}
              description={t('settings.agentVoice.theOthersInYour')}
              after={
                <Switch
                  variant="Primary"
                  value={prefs.share}
                  onChange={(share) => updateAgentVoicePrefs({ share })}
                />
              }
            />
          </>
        )}
      </InsetGroup>
    </InsetSection>
  );
}
