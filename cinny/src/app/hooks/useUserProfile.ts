import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { UserEvent, UserEventHandlerMap } from 'matrix-js-sdk';
import { useMatrixClient } from './useMatrixClient';

export type UserProfile = {
  avatarUrl?: string;
  displayName?: string;
};
export const useUserProfile = (userId: string) => {
  const mx = useMatrixClient();
  const avatarRevision = useRef(0);

  const [profile, setProfile] = useState<UserProfile>(() => {
    const user = mx.getUser(userId);
    return {
      avatarUrl: user?.avatarUrl,
      displayName: user?.displayName,
    };
  });
  const updateAvatar = useCallback((avatarUrl?: string) => {
    avatarRevision.current += 1;
    setProfile((current) => ({ ...current, avatarUrl }));
  }, []);

  useEffect(() => {
    let active = true;
    const revision = avatarRevision.current;
    const user = mx.getUser(userId);
    const onAvatarChange: UserEventHandlerMap[UserEvent.AvatarUrl] = (event, myUser) => {
      updateAvatar(myUser.avatarUrl);
    };
    const onDisplayNameChange: UserEventHandlerMap[UserEvent.DisplayName] = (event, myUser) => {
      setProfile((cp) => ({
        ...cp,
        displayName: myUser.displayName,
      }));
    };

    // Unknown users, other servers that are offline, rate limits: keep what the room knows.
    mx.getProfileInfo(userId)
      .then((info) => {
        if (!active) return;
        const avatarIsCurrent = avatarRevision.current === revision;
        setProfile((current) => ({
          avatarUrl: avatarIsCurrent ? info.avatar_url : current.avatarUrl,
          displayName: info.displayname,
        }));
      })
      .catch(() => undefined);

    user?.on(UserEvent.AvatarUrl, onAvatarChange);
    user?.on(UserEvent.DisplayName, onDisplayNameChange);
    return () => {
      active = false;
      user?.removeListener(UserEvent.AvatarUrl, onAvatarChange);
      user?.removeListener(UserEvent.DisplayName, onDisplayNameChange);
    };
  }, [mx, userId, updateAvatar]);

  return useMemo(() => ({ ...profile, updateAvatar }), [profile, updateAvatar]);
};
