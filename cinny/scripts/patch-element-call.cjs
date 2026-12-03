// Narrow, checked patch of the pinned Element Call build; fail closed on upstream changes.
const fs = require('node:fs');
const path = require('node:path');
const marker = '/* diddy-voice-boost */';
const settingsMarker = '/* diddy-call-settings */';

function patchSettings(source) {
  if (source.includes(settingsMarker)) return source;
  const blur = /\b(\w+)=new \w+\(`background-blur`,!1\)/g;
  const blurSupport = /\b(\w+)=\(\)=>\w+\.isSupported&&\w+\.isSupported(?=,\w+=``\+new URL\(`selfie_segmenter-)/g;
  const tabs = /(\w+)=\[\w+,\w+\];return (\w+)===null&&\1\.push\(\w+\),\1\.push\(\w+\)(?=,\w+&&\1\.push)/g;
  const selection = /(label:\w+\(`common.settings`\),)tab:(\w+),onTabChange:(\w+),tabs:(\w+)/g;
  const [blurMatch] = [...source.matchAll(blur)];
  const [supportMatch] = [...source.matchAll(blurSupport)];
  const [tabsMatch] = [...source.matchAll(tabs)];
  if ([blur, blurSupport, tabs, selection].some((pattern) => [...source.matchAll(pattern)].length !== 1)) {
    throw new Error('Element Call settings changed; review the Diddy camera and preferences controls');
  }
  const [, setting] = blurMatch;
  const [, supported] = supportMatch;
  return source
    // Keep the original live setting and capability check behind Diddy's video chevron.
    .replace(supportMatch[0], `${supportMatch[0]},${settingsMarker}diddyBackgroundBlur=(window.__diddyBackgroundBlur={supported:${supported},get:${setting}.getValue,set:${setting}.setValue})`)
    // Audio and video have their own Diddy controls. Keep the remaining Element Call tabs.
    .replace(tabsMatch[0], tabsMatch[0].replace(/^\w+=\[\w+,\w+\]/, `${tabsMatch[1]}=[]`))
    .replace(selection, (_, label, tab, onChange, list) =>
      `${label}tab:${list}.some(item=>item.key===${tab})?${tab}:"preferences",onTabChange:${onChange},tabs:${list}`);
}

function patch(source) {
  if (source.includes(marker)) return patchSettings(source);
  const slider = /onValueChange:(\w+)\.adjustPlaybackVolume,onValueCommit:\1\.commitPlaybackVolume,min:0,max:1,step:\.01/g;
  const sink = 'setVolume(e){var t;for(let n of this.attachedElements)';
  const attach = 'this.elementVolume&&this.setVolume(this.elementVolume),e}detach(e)';
  if ([...source.matchAll(slider)].length !== 1 || source.split(sink).length !== 2 || source.split(attach).length !== 2) {
    throw new Error('Element Call voice volume hooks changed; review boost patch');
  }
  return patchSettings(source.replace(attach, 'this.elementVolume!==void 0&&this.setVolume(this.elementVolume),e}detach(e)')
    .replace(slider, (s) => s.replace('max:1,', 'max:2,'))
    .replace(sink, `${marker}setVolume(e){if(window.__diddyTrackVolume?.(this,e))return;e=Math.min(1,e);var t;for(let n of this.attachedElements)`));
}
module.exports = { patch };
if (require.main === module) {
  const source = path.join(__dirname, '../node_modules/@element-hq/element-call-embedded/dist');
  const output = path.join(__dirname, '../.element-call');
  fs.rmSync(output, { recursive: true, force: true });
  fs.cpSync(source, output, { recursive: true });
  const dir = path.join(output, 'assets');
  for (const file of fs.readdirSync(dir).filter((f) => /^index-.*\.js$/.test(f))) {
    const target = path.join(dir, file);
    const before = fs.readFileSync(target, 'utf8');
    const after = patch(before);
    if (after !== before) fs.writeFileSync(target, after);
  }
}
