import React, { useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { XPost, XPostContent, XPostMedia } from '../../plugins/xPost';
import { UrlPreviewContent } from './UrlPreview';
import * as css from './XPostPreview.css';

function XVideo({ media }: { media: Extract<XPostMedia, { type: 'video' }> }) {
  const { t } = useTranslation();
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <Text size="T200">{t('ios.chatMore.canTPlayThisVideo')}</Text>;
  if (playing) {
    // FxTwitter does not provide caption tracks. Start only after the user presses Play.
    return (
      // eslint-disable-next-line jsx-a11y/media-has-caption
      <video
        className={css.video}
        src={media.url}
        poster={media.poster}
        controls
        autoPlay
        playsInline
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <button
      className={css.poster}
      type="button"
      aria-label={t('common.xPost.playVideo')}
      onClick={() => setPlaying(true)}
    >
      {media.poster && (
        <img
          className={css.posterImage}
          src={media.poster}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
        />
      )}
      <Icon className={css.play} src={Icons.Play} size="400" />
    </button>
  );
}

function PostBody({ post }: { post: XPostContent }) {
  return (
    <>
      <a
        className={css.author}
        href={`https://x.com/i/status/${post.id}`}
        target="_blank"
        rel="noreferrer"
      >
        <Text as="span" size="T300">
          <b>{post.author}</b>
        </Text>
        <Text as="span" size="T200" priority="300">
          @{post.handle}
        </Text>
      </a>
      {post.text && (
        <Text className={css.text} size="T300">
          {post.text}
        </Text>
      )}
      {post.media.map((media) =>
        media.type === 'video' ? (
          <XVideo key={media.url} media={media} />
        ) : (
          <a key={media.url} href={media.url} target="_blank" rel="noreferrer">
            <img
              className={css.photo}
              src={media.url}
              alt={media.alt || 'X'}
              loading="lazy"
              referrerPolicy="no-referrer"
            />
          </a>
        )
      )}
    </>
  );
}

export function XPostPreview({ post }: { post: XPost }) {
  const { t } = useTranslation();
  return (
    <UrlPreviewContent>
      <Text size="T200" priority="300">
        X
      </Text>
      <PostBody post={post} />
      {post.quote && (
        <div className={css.quote}>
          <Text size="T200" priority="300">
            {t('common.xPost.quotedPost')}
          </Text>
          <PostBody post={post.quote} />
        </div>
      )}
    </UrlPreviewContent>
  );
}
