import { useEffect } from 'react';
import { CallEmbed } from '../plugins/call';
import { cachedLiveKitRooms } from '../plugins/call/callMute';
import { installShareWatchStyle, startShareWatchSync } from '../plugins/call/shareWatch';
import { restoreShareVolumes } from '../plugins/call/shareVolume';
import { tileUserId } from '../plugins/callFrameMenu';
import { useMatrixClient } from '../hooks/useMatrixClient';

const storage = (): Storage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

/**
 * Screen shares only on request (#206) for the whole call, not only while its room is open:
 * shares you did not open stay silent and are not downloaded, and remembered stream volumes are
 * applied, also while you read another room (see startShareWatchSync).
 */
export function CallShareWatchSync({ embed }: { embed: CallEmbed }) {
  const mx = useMatrixClient();
  const myUserId = mx.getUserId() ?? undefined;
  useEffect(
    () =>
      startShareWatchSync<Document>({
        getDoc: () => embed.document,
        getRooms: (doc) => cachedLiveKitRooms(doc),
        myUserId,
        installStyle: installShareWatchStyle,
        onPass: (doc) => restoreShareVolumes(doc, (tile) => tileUserId(tile as Element), storage()),
      }),
    [embed, myUserId]
  );
  return null;
}
