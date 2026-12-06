import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const author = style({
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  gap: toRem(6),
  color: 'inherit',
  textDecoration: 'none',
  overflowWrap: 'anywhere',
  selectors: { '&:hover': { textDecoration: 'underline' } },
});

export const text = style({
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

export const quote = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  marginTop: config.space.S100,
  padding: config.space.S300,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R300,
});

const media = style({
  display: 'block',
  width: '100%',
  maxHeight: toRem(300),
  marginTop: config.space.S100,
  borderRadius: config.radii.R300,
  objectFit: 'contain',
});

export const photo = media;
export const video = style([media, { background: '#000' }]);

export const poster = style([
  video,
  {
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    aspectRatio: '16 / 9',
    padding: 0,
    border: 0,
    overflow: 'hidden',
    cursor: 'pointer',
  },
]);

export const posterImage = style({
  position: 'absolute',
  width: '100%',
  height: '100%',
  objectFit: 'contain',
});

export const play = style({
  position: 'relative',
  width: toRem(48),
  height: toRem(48),
  padding: toRem(12),
  color: '#fff',
  background: 'rgba(0, 0, 0, 0.72)',
  borderRadius: '50%',
  boxSizing: 'border-box',
});
