// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EditListDocument } from '@video-workbench/core';
import type { ProjectEditListState } from '../../components/useProjectEditList';
import { CutTimeline } from './CutTimeline';
import { SoundEffectTrack } from '../sound-effects/SoundEffectTrack';
import { MarkerTrack } from '../markers/MarkerTrack';
import { runtimeProtection } from '../../runtime/activity';

vi.mock('./CutVideoFilmstrip',()=>({CutVideoFilmstrip:()=>null}));
vi.mock('./CutAudioWaveform',()=>({CutAudioWaveform:()=>null}));
vi.mock('../sound-effects/soundEffectWaveform',async original=>({...await original<typeof import('../sound-effects/soundEffectWaveform')>(),requestSoundEffectPeaks:vi.fn(async()=>[])}));
vi.mock('../../product/projectEvents',()=>({subscribeProjectFileChanges:()=>()=>{}}));
Reflect.set(globalThis,'IS_REACT_ACT_ENVIRONMENT',true);
let root:Root|null=null;
let protectionSpy:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{
  protectionSpy=vi.spyOn(runtimeProtection,'set');
  vi.spyOn(HTMLDialogElement.prototype,'showModal').mockImplementation(function(this:HTMLDialogElement){this.open=true;});
  vi.spyOn(HTMLDialogElement.prototype,'close').mockImplementation(function(this:HTMLDialogElement){this.open=false;});
});
afterEach(()=>{if(root)act(()=>root!.unmount());root=null;const keys=new Set(protectionSpy.mock.calls.map(call=>call[0] as symbol));vi.restoreAllMocks();for(const key of keys)runtimeProtection.set(key,false);vi.unstubAllGlobals();document.body.replaceChildren();});

async function setup(){
  const host=document.createElement('div'),settings=document.createElement('div');document.body.append(host,settings);root=createRoot(host);
  let project='test',hold:Promise<void>|null=null;
  const writes:Array<{url:string;body:any}>=[];
  const saved=vi.fn(),patch=vi.fn(async()=>doc),undo=vi.fn();
  const doc:EditListDocument={schemaVersion:1,projectId:'test',duration:10,sourceDuration:10,mode:'cuts-derived',baseCutsRevision:'a'.repeat(64),baseTranscriptRevision:'b'.repeat(64),segments:[0,1].map(i=>({id:`main-${i}`,source:'input/source.mp4',sourceStart:i*5,sourceEnd:(i+1)*5,timelineStart:i*5,trackId:'a-roll',playbackRate:1}))};
  const data=new Map<string,any>();
  const read=(url:string)=>{
    if(!data.has(url))data.set(url,{revision:'r1',editRevision:'e1',duration:10,stale:false,document:{schemaVersion:1,editRevision:'e1',...(url.endsWith('/markers')?{markers:[{id:'marker-1',start:3,duration:0,label:'note'}]}:{cues:[{id:'audio-1',assetId:'asset-1',label:'ding.wav',start:1,sourceIn:0,sourceOut:1,gainDb:-12,fadeIn:0,fadeOut:0,mute:false}]})}});
    return data.get(url);
  };
  const fetcher=vi.fn(async(url:string,init?:RequestInit)=>{
    if(url.endsWith('/assets')){if(hold)await hold;return new Response(JSON.stringify({manifest:{assetId:'imported',duration:1}}));}
    if(init?.method==='PUT'){const body=JSON.parse(String(init.body));writes.push({url,body});if(hold)await hold;data.set(url,{...read(url),revision:'r2',document:body.document});}
    return new Response(JSON.stringify(read(url)));
  });vi.stubGlobal('fetch',fetcher);
  const render=async()=>{const editList:ProjectEditListState={projectId:project,document:{...doc,projectId:project},revision:'e1',loading:false,ready:true,saveState:'idle',reload:vi.fn(async()=>true),patchOperation:patch,canUndo:true,undoLastEditListChange:vi.fn(async()=>{})};await act(async()=>root!.render(<CutTimeline projectId={project} editList={editList} timelineTime={2} onSeek={()=>{}} canUndo onUndo={undo} visualLayers={[{id:'visual-1',label:'画面',start:1,duration:2}]} soundEffectsTrack={(pps,width)=><SoundEffectTrack projectId={project} editRevision="e1" time={2} onSaved={saved} onSeek={()=>{}} pixelsPerSecond={pps} displayContentWidth={width} settingsTarget={settings}/>} markersTrack={(pps,width)=><MarkerTrack projectId={project} editRevision="e1" time={2} onSeek={()=>{}} pixelsPerSecond={pps} displayContentWidth={width}/>}/>));};
  await render();
  const button=(label:string)=>host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const main=()=>host.querySelector<HTMLElement>('[data-edl-segment-id="main-0"]')!;
  const audio=()=>host.querySelector<HTMLButtonElement>('[data-sfx-cue="audio-1"]')!;
  const marker=()=>host.querySelector<HTMLButtonElement>('[data-marker="marker-1"]')!;
  return{host,settings,button,main,audio,marker,writes,saved,patch,undo,render,hold:(p:Promise<void>)=>{hold=p;},switchProject:async()=>{project='next';await render();}};
}
it('toolbar deletion and keyboard deletion follow the same sole target across all three tracks',async()=>{
  const t=await setup();act(()=>t.main().click());expect(t.button('删除口播片段').disabled).toBe(false);
  act(()=>t.audio().click());expect(t.main().getAttribute('aria-selected')).toBe('false');expect(t.audio().classList.contains('selected')).toBe(true);
  await act(async()=>t.button('删除音效').click());expect(t.writes).toHaveLength(1);expect(t.writes[0].url).toContain('/sound-effects');expect(t.writes[0].body.document.cues).toEqual([]);expect(t.patch).not.toHaveBeenCalled();
  act(()=>t.main().click());act(()=>t.marker().click());expect(t.main().getAttribute('aria-selected')).toBe('false');
  await act(async()=>t.marker().dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true})));
  expect(t.writes).toHaveLength(2);expect(t.writes[1].url).toContain('/markers');expect(t.writes[1].body.document.markers).toEqual([]);expect(t.patch).not.toHaveBeenCalled();
});
it('unsupported visuals clear the previous editable target and cannot accidentally delete narration',async()=>{
  const t=await setup();act(()=>t.main().click());const visual=t.host.querySelector<HTMLElement>('[data-visual-layer-id="visual-1"]')!;
  act(()=>visual.dispatchEvent(new PointerEvent('pointerdown',{button:0,bubbles:true})));
  expect(t.button('删除画面').disabled).toBe(true);expect(t.main().getAttribute('aria-selected')).toBe('false');
  act(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true})));
  expect(t.patch).not.toHaveBeenCalled();expect(t.writes).toHaveLength(0);
});
it('dirty audio disables both delete routes with a visible reason and leaves normal text undo alone',async()=>{
  const t=await setup();act(()=>t.audio().click());
  const input=t.settings.querySelector<HTMLInputElement>('input[aria-label="音量（dB）"]')!;
  act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'-6');input.dispatchEvent(new Event('input',{bubbles:true}));});
  expect(t.button('删除音效').disabled).toBe(true);expect(t.host.querySelector('[role="status"]')?.textContent).toContain('请先保存或取消音效调整');
  await act(async()=>{t.button('删除音效').click();t.audio().dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true}));});
  expect(t.writes).toHaveLength(0);expect(t.patch).not.toHaveBeenCalled();
  const undoKey=new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true});act(()=>input.dispatchEvent(undoKey));expect(undoKey.defaultPrevented).toBe(false);expect(t.undo).not.toHaveBeenCalled();
});
it('a delayed audio deletion cannot clear the new project selection or call old onSaved',async()=>{
  const t=await setup();let finish!:()=>void;t.hold(new Promise(resolve=>{finish=resolve;}));act(()=>t.audio().click());
  await act(async()=>t.button('删除音效').click());expect(t.writes).toHaveLength(1);
  await t.switchProject();expect(t.button('删除片段').disabled).toBe(true);act(()=>t.audio().click());
  await act(async()=>finish());expect(t.audio().classList.contains('selected')).toBe(true);expect(t.saved).not.toHaveBeenCalled();expect(t.button('删除音效').disabled).toBe(false);
});
it.each(['audio import','marker add'])('a delayed %s does not steal the selection made while it was saving',async(kind)=>{
  const t=await setup();let finish!:()=>void;t.hold(new Promise(resolve=>{finish=resolve;}));
  if(kind==='audio import'){
    const input=t.settings.querySelector<HTMLInputElement>('input[type="file"]')!;Object.defineProperty(input,'files',{configurable:true,value:[new File(['pcm'],'new.wav',{type:'audio/wav'})]});await act(async()=>input.dispatchEvent(new Event('change',{bubbles:true})));
  }else await act(async()=>t.button('在播放头处加标记').click());
  act(()=>t.main().click());await act(async()=>finish());
  expect(t.main().getAttribute('aria-selected')).toBe('true');expect(t.button('删除口播片段').disabled).toBe(false);
  expect(t.host.querySelector('.cf-sfx-cue.selected,.cf-marker.selected')).toBeNull();expect(t.host.querySelector('dialog')?.open).toBe(false);
});
