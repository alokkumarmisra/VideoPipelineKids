import { useEffect, useMemo, useRef, useState } from "react";
import { loadPace } from "./GenerationProgressBar";
import movieMasterPrompt from "../movieMasterPrompt.txt?raw";

type Ref = { reference_id: string; view: string; file_path: string; status: string };
type Costume = { costume_id: string; name: string; description: string; color: string; fabric: string; accessories: string; reference_path: string|null; approval_status: string };
type Character = { character_id: string; name: string; identity: Record<string,string>; personality: string; background: string; voice_profile: string; description: string; relationships: unknown[]; identity_version: number; approval_status: string; identity_locked: boolean; canonical_reference_id: string | null; references: Ref[]; costumes: Costume[] };
type Project = { movie_id: string; title: string; characters: Character[]; environment_assets?:EnvironmentAsset[]; story_analyses?:Array<{analysis_id:string;source_text:string;status:string;created_at:string;result:any}>; screenplay: { logline:string; synopsis:string; plot:Array<{act:number;title:string;beats:string[]}>; screenplay_text:string; status:string }|null; scenes: Array<Record<string,any>> };
type Workflow = { workflow: string; model_name: string; model_type: string; resolution: string; image_reference_support: string; identity_conditioning: string; multiple_reference_support: string; video_reference_support: string; limitations: string };
type CapabilityInventory = { status:string; detail?:string; node_count?:number; identity_reference_nodes?:string[]; checkpoint_models?:string[]; model_inventory_status?:string };
type DirectorReference = { board_id:string; asset_id:string; blueprint_id:string; type:"character"|"location"|"object"; name:string; prompt:string; description:string; preview_url:string };
type MovieShotAsset = { asset_id:string; shot_id:string; kind:string; version:number; status:string; workflow:string; model:string; file_path?:string };
type MovieJob = { job_id:string; shot_id:string; kind:string; status:string; error:string|null; created_at?:string };
type EnvironmentAsset = { asset_id:string; movie_id:string; kind:"location"|"object"; name:string; description:string; aliases:string[]; identity_version:number; reference_path:string|null; reference_status:string; approval_status:string; identity_locked:boolean };
const VIEWS = ["canonical_face", "front_portrait", "three_quarter", "left_profile", "right_profile", "full_body_front", "full_body_side", "full_body_back", "neutral", "happy", "sad", "angry", "surprised", "fearful", "crying"];
const IDENTITY_FIELDS = ["age","gender_presentation","height","body_type","skin_tone","facial_structure","eye_shape_color","nose_shape","lips","jawline","hairstyle","hair_color","distinguishing_features"];
const emptyCharacter = () => ({ name:"", identity:Object.fromEntries(IDENTITY_FIELDS.map(x=>[x,""])), personality:"", background:"", voice_profile:"", description:"", relationships:[] });
async function api<T>(url:string, method="GET", body?:unknown):Promise<T> {
  const response=await fetch(url,{method,headers:body?{"Content-Type":"application/json"}:undefined,body:body?JSON.stringify(body):undefined});
  const data=await response.json().catch(()=>({})); if(!response.ok) throw new Error(data.error||`Request failed (${response.status})`); return data as T;
}
function imageUrl(ref:Ref){return `/api/movie/references/${encodeURIComponent(ref.reference_id)}/image`;}
function normalizedMentionText(value:unknown){return String(value??"").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();}
function displayStoryValue(value:unknown):string { if(value==null||value==="")return "Unknown"; if(typeof value==="string"||typeof value==="number"||typeof value==="boolean")return String(value); if(Array.isArray(value))return value.map(displayStoryValue).join(", "); return JSON.stringify(value); }

export default function MoviePage(){
  const [projects,setProjects]=useState<Project[]>([]),[project,setProject]=useState<Project|null>(null),[active,setActive]=useState<Character|null>(null),[tab,setTab]=useState("Dashboard"),[capabilities,setCapabilities]=useState<Workflow[]>([]),[inventory,setInventory]=useState<CapabilityInventory>({status:"checking"}),[directorRefs,setDirectorRefs]=useState<DirectorReference[]>([]),[directorPick,setDirectorPick]=useState(""),[directorEnvironmentPick,setDirectorEnvironmentPick]=useState(""),[packetReports,setPacketReports]=useState<Record<string,string>>({}),[shotAssets,setShotAssets]=useState<MovieShotAsset[]>([]),[movieJobs,setMovieJobs]=useState<MovieJob[]>([]),[previewAsset,setPreviewAsset]=useState<MovieShotAsset|null>(null);
  const projectId=project?.movie_id;
  const [shotCastDrafts,setShotCastDrafts]=useState<Record<string,{character_ids:string[];costume_ids:string[];location_ids?:string[];object_ids?:string[]}>>({});
  const [storyDraft,setStoryDraft]=useState(""), [storyMasterPrompt,setStoryMasterPrompt]=useState(movieMasterPrompt.trim()), [storyAnalyzing,setStoryAnalyzing]=useState(false), [storyLiveText,setStoryLiveText]=useState("");
  const storyLiveAreaRef=useRef<HTMLTextAreaElement|null>(null);
  const storyLiveLastActivityRef=useRef(0);
  const [form,setForm]=useState<any>(emptyCharacter()),[costume,setCostume]=useState({name:"",description:"",color:"",fabric:"",accessories:"",reference_data_url:""}),[environmentForm,setEnvironmentForm]=useState({kind:"location" as "location"|"object",name:"",description:"",aliases:""}),[editingEnvironmentId,setEditingEnvironmentId]=useState<string|null>(null),[view,setView]=useState(VIEWS[0]),[error,setError]=useState(""),[busy,setBusy]=useState(false),[notice,setNotice]=useState(""),[newMovieOpen,setNewMovieOpen]=useState(false),[newMovieTitle,setNewMovieTitle]=useState("");
  const [jsonImportOpen,setJsonImportOpen]=useState(false),[jsonImportContent,setJsonImportContent]=useState(""), [importSource,setImportSource]=useState<"file"|"paste">("file");
  const [aiExtractOpen,setAiExtractOpen]=useState(false), [aiExtractResult,setAiExtractResult]=useState<any|null>(null), [aiExtractSource,setAiExtractSource]=useState<"story"|"json">("story");
  const refresh=async(id?:string)=>{const all=await api<Project[]>("/api/movie/projects");setProjects(all);const selected=id||project?.movie_id||all[0]?.movie_id;if(selected){const p=await api<Project>(`/api/movie/projects/${encodeURIComponent(selected)}`);setProject(p);if(active)setActive(p.characters.find(c=>c.character_id===active.character_id)||null);}else setProject(null);};
  useEffect(()=>{void refresh().catch(e=>setError(e.message));void api<{workflows:Workflow[];inventory:CapabilityInventory}>('/api/movie/capabilities').then(x=>{setCapabilities(x.workflows);setInventory(x.inventory);}).catch(e=>setInventory({status:"unavailable",detail:e.message}));void api<DirectorReference[]>("/api/movie/director-references").then(setDirectorRefs).catch(()=>setDirectorRefs([]));},[]);
  useEffect(()=>{setShotCastDrafts({});},[projectId]);
  useEffect(()=>{if(!projectId)return;let live=true;const load=()=>void api<{assets:MovieShotAsset[];jobs:MovieJob[]}>(`/api/movie/projects/${encodeURIComponent(projectId)}/jobs`).then(data=>{if(live){setShotAssets(data.assets);setMovieJobs(data.jobs);}}).catch(()=>{});load();const timer=window.setInterval(load,1500);return()=>{live=false;window.clearInterval(timer);};},[projectId]);
  const choose=(c:Character|null)=>{setActive(c);setForm(c?{name:c.name,identity:{...c.identity},personality:c.personality,background:c.background,voice_profile:c.voice_profile,description:c.description,relationships:c.relationships}:emptyCharacter());};
  const run=async(work:()=>Promise<void>)=>{setBusy(true);setError("");setNotice("");try{await work();}catch(e){setError(e instanceof Error?e.message,String(e));}finally{setBusy(false);}};
  const createMovie=()=>run(async()=>{const title=newMovieTitle.trim();if(!title)throw new Error("Enter a movie title to continue.");const created=await api<Project>("/api/movie/projects","POST",{title});await refresh(created.movie_id);choose(null);setNewMovieOpen(false);setNewMovieTitle("");setNotice("Movie project created.");});
  const openJsonImport=()=>setJsonImportOpen(true);
  const closeJsonImport=()=>{setJsonImportOpen(false);setJsonImportContent("");};
  const handleJsonImport=async()=>{setImportSource("file");setJsonImportOpen(true);};
  const handlePasteJson=async()=>{setImportSource("paste");setJsonImportContent("");setJsonImportOpen(true);};
  const confirmJsonImport=async(event:Event)=>{setJsonImportOpen(false);let data:string;if(importSource==="file"){const file=(event.target as HTMLInputElement).files?.[0];if(!file)return;const reader=new FileReader();reader.onload=()=>{data=String(reader.result);confirmJsonImportInternal(data);};reader.onerror=()=>setError("Failed to read file");reader.readAsDataURL(file);}else{data=jsonImportContent;confirmJsonImportInternal(data);}};
  const confirmJsonImportInternal=async(data:string)=>{setBusy(true);setError("");setNotice("");try{
    const parsed=JSON.parse(data);
    if(parsed.scenes&&Array.isArray(parsed.scenes)){await refresh(project?.movie_id);const pid=project?.movie_id;if(!pid)throw new Error("No project selected");await api(`/api/movie/projects/${encodeURIComponent(pid)}/production`,"PUT",{screenplay:parsed.screenplay||{},scenes:parsed.scenes});await refresh(pid);setNotice(`Imported ${parsed.scenes.length} scenes from JSON.`);}
    else if(parsed.characters||parsed.environment_assets){await refresh(project?.movie_id);const pid=project?.movie_id;if(!pid)throw new Error("No project selected");await api(`/api/movie/projects/${encodeURIComponent(pid)}/characters`,"POST",parsed);await refresh(pid);setNotice("Imported characters and environment assets.");}
    else{setAiExtractResult(parsed);setAiExtractSource("json");setAiExtractOpen(true);}}
  }catch(e){setError(e instanceof Error?e.message:"Invalid JSON");}finally{setBusy(false};}();
  const openAiExtract=()=>setAiExtractOpen(true);
  const closeAiExtract=()=>{setAiExtractOpen(false);setAiExtractResult(null);setAiExtractSource("story");setStoryDraft("");setStoryMasterPrompt("");};
  const runAiExtract=async()=>{setStoryAnalyzing(true);setError("");setNotice("");try{
    const liveId=`movie-live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`;(window as any).__movieStoryLiveId=liveId;storyLiveLastActivityRef.current=0;setStoryLiveText("");setStoryAnalyzing(true);await api(`/api/movie/projects/${project.movie_id}/story-analysis`,"POST",{story:storyDraft.trim(),master_prompt:storyMasterPrompt.trim(),liveId});await refresh(project.movie_id);setNotice("Story analysis saved for review; production records were not changed.");}catch (e){setError(e instanceof Error?e.message:"AI extraction failed");}finally{setStoryAnalyzing(false);if(liveId)liveEnd(liveId);}};
  const liveBegin=(id:string,phase:string)=>{};
  const liveEnd=(id:string)=>{};
  useEffect(()=>{const area=storyLiveAreaRef.current;if(!area||Date.now()-storyLiveLastActivityRef.current<10000)return;requestAnimationFrame(()=>{const latest=storyLiveAreaRef.current;if(latest)latest.scrollTop=latest.scrollHeight;});},[storyLiveText]);
  useEffect(()=>{if(!projectId)return;let live=true;const load=()=>void api<{assets:MovieShotAsset[];jobs:MovieJob[]}>(`/api/movie/projects/${encodeURIComponent(projectId)}/jobs`).then(data=>{if(live){setShotAssets(data.assets);setMovieJobs(data.jobs);}}).catch(()=>{});load();const timer=window.setInterval(load,1500);return()=>{live=false;window.clearInterval(timer);};},[projectId]);
  const [storyAnalysis,setStoryAnalysis]=useState<Array<{analysis_id:string;result:any;source_text:string;created_at:string}>>([]);
  const [storyAnalysisIndex,setStoryAnalysisIndex]=useState(-1);
  useEffect(()=>{const loadAnalysis=async()=>{const analyses=await api<Array<{analysis_id:string;result:any;source_text:string;created_at:string}>>(`/api/movie/projects/${project.movie_id}/story-analyses`);setStoryAnalysis(analyses);setStoryAnalysisIndex(analyses.length-1);};if(projectId)loadAnalysis();},[projectId]);
  const tabs=["Dashboard","Story & Screenplay","Character Reference Studio","Character Bible","Costume Library","Identity Lock & Approval","Location & Object Bible","Scene & Shot Planner","Continuity Manager"];
  const approvedCount=project?.characters.filter(c=>c.approval_status==="approved"&&c.canonical_reference_id).length||0;
  const selectedCanonical=useMemo(()=>active?.references.find(r=>r.reference_id===active.canonical_reference_id),[active]);
  const checkShotPacket=(shotId:string)=>run(async()=>{
    const result=await api<{packets:Array<{character_id:string;canonical_face_reference:string}>;environment:{locations:EnvironmentAsset[];objects:EnvironmentAsset[]}}>(`/api/movie/shots/${encodeURIComponent(shotId)}/reference-packets`);
    const files=result.packets.map(packet=>packet.canonical_face_reference.split(/[\\/]/).pop()).join(", ")||"no characters";
    const places=result.environment.locations.map(asset=>asset.name),objects=result.environment.objects.map(asset=>asset.name);
    setPacketReports({...packetReports,[shotId]:`${result.packets.length} character packet(s) · ${files} · locations: ${places.join(", ")||"none matched"} · objects: ${objects.join(", ")||"none matched"}`});
  });
  const generateKeyframe=(shotId:string)=>run(async()=>{await api(`/api/movie/shots/${encodeURIComponent(shotId)}/keyframe`,"POST",{});setNotice("Keyframe job submitted to ComfyUI. Watch its status here; the image will appear for review after rendering.");});
  const saveShotAssignments=(shotId:string)=>run(async()=>{if(!project)throw new Error("Choose a movie first");const assignment=shotCastDrafts[shotId];if(!assignment)return;const scenes=project.scenes.map(scene=>({...scene,shots:scene.shots.map((shot:any)=>shot.shot_id===shotId?{...shot,...assignment}:shot)}));await api(`/api/movie/projects/${encodeURIComponent(project.movie_id)}/production`,"PUT",{screenplay:project.screenplay||{},scenes});await refresh(project.movie_id);setShotCastDrafts(current=>{const next={...current};delete next[shotId];return next;});setNotice("Shot cast, costumes, locations, and objects saved.");});
  const autoAssignMentionedCast=(scene:any,shot:any)=>{if(!project)return;const text=normalizedMentionText([scene.title,scene.summary,shot.action,shot.body_movement,shot.expression,shot.emotion,shot.dialogue].join(" "));const matches=project.characters.filter(character=>[character.name,character.character_id].some(label=>{const needle=normalizedMentionText(label);return needle&&(` ${text} `).includes(` ${needle} `);})).map(character=>character.character_id);if(!matches.length){setNotice("No registered character names or IDs found in this scene/shot text. Select the cast manually.");return;}setShotCastDrafts(current=>{const prior=current[shot.shot_id]??{character_ids:shot.character_ids??[],costume_ids:shot.costume_ids??[],location_ids:shot.location_ids??[],object_ids:shot.object_ids??[]};return {...current,[shot.shot_id]:{...prior,character_ids:Array.from(new Set([...prior.character_ids,...matches]))}};});setNotice(`Matched ${matches.map(id=>project.characters.find(character=>character.character_id===id)?.name||id).join(", ")} by name/ID. Review the cast and save it before generating.`);};
  const saveEnvironmentAsset=()=>run(async()=>{if(!project)throw new Error("Choose a movie first");const body={...environmentForm,aliases:environmentForm.aliases.split(",").map(value=>value.trim()).filter(Boolean)};if(editingEnvironmentId)await api(`/api/movie/environment-assets/${encodeURIComponent(editingEnvironmentId)}`,"PUT",body);else await api(`/api/movie/projects/${encodeURIComponent(project.movie_id)}/environment-assets`,"POST",body);await refresh(project.movie_id);setEnvironmentForm({kind:"location",name:"",description:"",aliases:""});setEditingEnvironmentId(null);setNotice("Location/object details saved. Upload and approve its reference, then lock it for generation.");});
  const importDirectorEnvironment=()=>run(async()=>{if(!project)throw new Error("Choose a movie first");if(!directorEnvironmentPick)throw new Error("Choose an approved Director location or object");const [board_id,asset_id]=directorEnvironmentPick.split(":");await api(`/api/movie/projects/${encodeURIComponent(project.movie_id)}/environment-assets/director-reference`,"POST",{board_id,asset_id});await refresh(project.movie_id);setDirectorEnvironmentPick("");setNotice("Approved Director world asset linked to this Movie and locked for reuse. Its reference image was not copied.");});
  const editEnvironmentAsset=(asset:EnvironmentAsset)=>{setEditingEnvironmentId(asset.asset_id);setEnvironmentForm({kind:asset.kind,name:asset.name,description:asset.description,aliases:asset.aliases.join(", ")});};
  const uploadEnvironmentReference=(assetId:string,file?:File)=>{if(!file)return;return run(async()=>{const data=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(reader.error);reader.readAsDataURL(file);});await api(`/api/movie/environment-assets/${encodeURIComponent(assetId)}/reference`,"POST",{data_url:data});await refresh(projectId);setNotice("Reference uploaded for review.");});};
  const approveEnvironmentReference=(assetId:string)=>run(async()=>{await api(`/api/movie/environment-assets/${encodeURIComponent(assetId)}/reference/approve`,"POST",{});await refresh(projectId);setNotice("Reference approved. Lock the location/object to use it in keyframes.");});
  const lockEnvironmentAsset=(assetId:string,locked:boolean)=>run(async()=>{await api(`/api/movie/environment-assets/${encodeURIComponent(assetId)}/${locked?"unlock":"lock"}`,"POST",{});await refresh(projectId);setNotice(locked?"Location/object unlocked for editing.":"Location/object identity locked for keyframes.");});
  const changeShotCharacters=(shot:any,character_ids:string[])=>setShotCastDrafts(current=>{const prior=current[shot.shot_id]??{character_ids:shot.character_ids??[],costume_ids:shot.costume_ids??[],location_ids:shot.location_ids??[],object_ids:shot.object_ids??[]};const allowed=project?.characters.filter(character=>character_ids.includes(character.character_id)).flatMap(character=>character.costumes.filter(item=>item.approval_status==="approved").map(item=>item.costume_id))??[];return {...current,[shot.shot_id]:{...prior,character_ids,costume_ids:prior.costume_ids.filter(id=>allowed.includes(id))}};});
  const reviewShotAsset=(assetId:string,status:"approve"|"reject")=>run(async()=>{await api(`/api/movie/shot-assets/${encodeURIComponent(assetId)}/${status}`,"POST",{});setNotice(status==="approve"?"Keyframe approved.":"Keyframe rejected; generate a new version when ready.");});
  const deleteShotAsset=(asset:MovieShotAsset)=>{const label=`${asset.kind==="keyframe"?"Keyframe":"Video"} v${asset.version}`;if(!window.confirm(`Delete ${label}? This permanently removes the media file.`))return;return run(async()=>{await api(`/api/movie/shot-assets/${encodeURIComponent(asset.asset_id)}/delete`,"DELETE");setShotAssets(current=>current.filter(row=>row.asset_id!==asset.asset_id));setPreviewAsset(current=>current?.asset_id===asset.asset_id?null:current);setNotice(`${label} deleted.`);};};
  const dashboardContent = project ? (
    <section className="movie-grid">
      <article className="movie-card movie-card-wide">
        <div className="movie-card-heading"><div><small>ACTIVE MOVIE</small><h2>{project.title}</h2></div><b>{project.movie_id}</b></div>
        <div className="movie-stats">
          <div><b>{project.characters.length}</b><span>registered characters</span></div>
          <div><b>{approvedCount}</b><span>locked identities</span></div>
          <div><b>{project.characters.reduce((n,c)=>n+c.references.length,0)}</b><span>reference images</span></div>
        </div>
        <div className="movie-checklist">
          <span className="done">✓ Movie identity store ready</span>
          <span className={project.characters.length?"done":""}>{project.characters.length?"✓":"○"} Character bible</span>
          <span className={approvedCount?"done":""}>{approvedCount?"✓":"○"} Approved canonical references</span>
          <span className="done">✓ Screenplay, 3 scenes, 6 shots, and continuity snapshots saved</span>
          <span>○ Generate and approve shot keyframes before the video-clip stage</span>
        </div>
      </article>
      <article className="movie-card">
        <small>AI STORY ANALYSIS</small>
        <h3>Extract production data from story</h3>
        <p>Paste your story below and the AI will extract characters, locations, objects, props, costumes, scenes, events, dialogue, continuity issues, synopsis, genre, and themes. Results are saved for review and can be used to populate the production records.</p>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginTop:12}}>
          <label>Original story<textarea rows={10} maxLength={120000} value={storyDraft} onChange={e=>setStoryDraft(e.target.value)} placeholder="Paste the complete story here. Original language and dialogue are preserved." style={{width:"100%",minHeight:200}}/></label>
          <label>Master Prompt<textarea rows={10} value={storyMasterPrompt} onChange={e=>setStoryMasterPrompt(e.target.value)} style={{width:"100%",minHeight:200,fontFamily:"monospace",fontSize:12}}/></label>
        </div>
        <div className="movie-inline-actions">
          <button className="primary" disabled={busy||!storyDraft.trim()} onClick={()=>void run(async()=>{const liveId=`movie-live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`;(window as any).__movieStoryLiveId=liveId;storyLiveLastActivityRef.current=0;setStoryLiveText("");setStoryAnalyzing(true);try{await api(`/api/movie/projects/${project.movie_id}/story-analysis`,"POST",{story:storyDraft,master_prompt:storyMasterPrompt,liveId});await refresh(project.movie_id);}finally{setStoryAnalyzing(false)};setNotice("Story analysis saved for review; production records were not changed.");})}>{busy?"Analyzing…":"Analyze story"}</button>
          <span>{storyDraft.length} / 120,000 characters</span>
        </div>
        {storyAnalyzing&&<div style={{marginTop:8}}>
          <label htmlFor="movie-story-live" style={{display:"flex",gap:8,alignItems:"center"}}><span className="pill running">🔴 LIVE</span><span style={{color:"var(--accent)"}}>Backend response — streaming live from Movie Story Analysis</span></label>
          <textarea ref={storyLiveAreaRef} onWheel={()=>{storyLiveLastActivityRef.current=Date.now();}} onPointerDown={()=>{storyLiveLastActivityRef.current=Date.now();}} onKeyDown={()=>{storyLiveLastActivityRef.current=Date.now();}} id="movie-story-live" readOnly value={storyLiveText} rows={6} placeholder="Waiting for the first tokens from the model…" spellCheck={false} style={{height:"16vh",fontFamily:"monospace",fontSize:12,resize:"vertical",whiteSpace:"pre-wrap",color:"#22c55e"}} />
        </div>}
        {project.story_analyses&&project.story_analyses.length>0&&<section className="movie-card">
          <small>PREVIOUS ANALYSES</small>
          {project.story_analyses.slice(-5).map((a)=>(
            <section key={a.analysis_id} className="movie-card">
              <h2>{displayStoryValue(a.result.synopsis)||"Story analysis"}</h2>
              <p><b>Genre:</b> {displayStoryValue(a.result.genre)} · <b>Themes:</b> {displayStoryValue(a.result.themes)}</p>
              <div className="movie-stats">{["characters","locations","objects","scenes","events","dialogue","continuity_issues"].map(k=><div key={k}><b>{Array.isArray(a.result[k])?a.result[k].length:0}</b><span>{k.replace(/_/g," ")}</span></div>)}</div>
              <details className="movie-screenplay"><summary>Full extraction and source evidence</summary><pre>{JSON.stringify(a.result,null,2)}</pre></details>
              <details className="movie-screenplay"><summary>Original source text</summary><pre>{a.source_text}</pre></details>
            </section>
          ))}
        </section>}
      </article>
      <article className="movie-card">
        <small>JSON IMPORT / EXPORT</small>
        <h3>Import project from JSON</h3>
        <p>Paste or upload a JSON config to seed your movie project with scenes, characters, and environment assets.</p>
        <div className="movie-inline-actions">
          <button onClick={()=>handleJsonImport()}>Upload JSON File</button>
          <button onClick={()=>handlePasteJson()}>Paste JSON</button>
        </div>
        {jsonImportOpen && (
          <div className="movie-modal-scrim" role="presentation" onMouseDown={(e)=>{if(e.target===e.currentTarget&&!busy)setJsonImportOpen(false);}}>
            <section className="movie-create-dialog" role="dialog" aria-modal="true" aria-labelledby="movie-create-title">
              <button className="movie-dialog-close" aria-label="Close" disabled={busy} onClick={()=>setJsonImportOpen(false)}>×</button>
              <div className="movie-dialog-icon">📋</div>
              <div className="movie-eyebrow">IMPORT JSON</div>
              <h2 id="movie-create-title">Paste or upload project JSON</h2>
              <p>Paste your JSON config or upload a file containing project scenes, characters, and environment assets.</p>
              <form onSubmit={(e)=>{e.preventDefault();void confirmJsonImport(e);}}>
                <textarea rows={10} maxLength={50000} value={jsonImportContent} onChange={(e)=>setJsonImportContent(e.target.value)} placeholder="Paste JSON here..." style={{width:"100%",minHeight:300,fontSize:12}} /></textarea>
                <div className="movie-dialog-actions">
                  <button type="button" disabled={busy} onClick={()=>setJsonImportOpen(false)}>Cancel</button>
                  <button className="primary" type="submit" disabled={busy||!jsonImportContent.trim()}>{busy?"Importing…":"Import"}</button>
                </div>
              </form>
            </section>
          </div>
        )}
      </article>
      <article className="movie-card">
        <small>CREATE SONG / AUDIO</small>
        <h3>Create audio for your movie</h3>
        <p>Generate songs, narration, or dialogue using AI audio models. Select the mode below.</p>
        <div className="movie-inline-actions">
          <button onClick={()=>void run(async()=>{await api(`/api/movie/projects/${project.movie_id}/production`,"PUT",{screenplay:project.screenplay||{},scenes:project.scenes});window.open(`/api/runs?scenario=${project.movie_id}&mode=dialogue`,"_blank");})}>Generate Dialogue</button>
          <button onClick={()=>void run(async()=>{await api(`/api/movie/projects/${project.movie_id}/production`,"PUT",{screenplay:project.screenplay||{},scenes:project.scenes});window.open(`/api/runs?scenario=${project.movie_id}&mode=song`,"_blank");})}>Generate Song</button>
        </div>
      </article>
    </section>
  ) : (
    <section className="movie-empty">
      <span>🎬</span>
      <h2>Start with a movie project</h2>
      <p>Your Movie characters and identity versions are saved in a Movie-specific database.</p>
      <button className="primary" onClick={()=>{setNewMovieTitle("");setNewMovieOpen(true);}}>Create movie</button>
    </section>
  );
  const tabContent = (
    <main className="movie-studio">
      <header className="movie-hero"><div><div className="movie-eyebrow">SANSKRITI AI STUDIO · MOVIE</div><h1>Character consistency comes first</h1></div><div className="movie-hero-stat"><b>{project?.characters.length||0}</b><span>characters</span><small>{approvedCount} identity locked</small></div></header>
      <section className="movie-project-bar"><label>Movie project<select value={projectId||""} onChange={e=>void run(()=>refresh(e.target.value))}><option value="">Choose a project</option>{projects.map(p=><option key={p.movie_id} value={p.movie_id}>{p.title} · {p.movie_id}</option>)}</select></label><button className="primary" disabled={busy} onClick={()=>{setNewMovieTitle("");setNewMovieOpen(true);}}>＋ New movie</button></section>
      <nav className="movie-tabs">{tabs.map(name=><button key={name} className={tab===name?"on":""} onClick={()=>setTab(name)}>{name}</button>)}</nav>
      {error&&<div className="movie-alert error">{error}</div>}{notice&&<div className="movie-alert">{notice}</div>}
      {dashboardContent}
      {tab==="Story & Screenplay"&&<>
        <section className="movie-card"><small>STORY INTAKE · SOURCE PRESERVED</small><h2>Analyze a complete story</h2><p>Analysis is saved separately from production records. Explicit facts, model inferences, unknowns, and evidence are shown for review; analysis never registers or approves entities automatically.</p>
        <div style={{display:"grid",gridTemplateColumns:"50% 50%",justifyContent:"space-between",gap:16}}>
          <label>Original story<textarea rows={16} maxLength={120000} value={storyDraft} onChange={e=>setStoryDraft(e.target.value)} placeholder="Paste the complete story here. Original language and dialogue are preserved." style={{width:"100%",minHeight:360}}/></label>
          <label>Master Prompt<textarea rows={16} value={storyMasterPrompt} onChange={e=>setStoryMasterPrompt(e.target.value)} style={{width:"100%",minHeight:360,fontFamily:"monospace",fontSize:12}}/></label>
        </div>
        <div className="movie-inline-actions"><button className="primary" disabled={busy||!storyDraft.trim()} onClick={()=>void run(async()=>{const liveId=`movie-live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`;(window as any).__movieStoryLiveId=liveId;storyLiveLastActivityRef.current=0;setStoryLiveText("");setStoryAnalyzing(true);try{await api(`/api/movie/projects/${project.movie_id}/story-analysis`,"POST",{story:storyDraft,master_prompt:storyMasterPrompt,liveId});await refresh(project.movie_id);}finally{setStoryAnalyzing(false)};setNotice("Story analysis saved for review; production records were not changed.");})}>{busy?"Analyzing…":"Analyze story"}</button><span>{storyDraft.length} / 120,000 characters</span></div>{storyAnalyzing&&<div style={{marginTop:8}}><label htmlFor="movie-story-live" style={{display:"flex",gap:8,alignItems:"center"}}><span className="pill running">🔴 LIVE</span><span style={{color:"var(--accent)"}}>Backend response — streaming live from Movie Story Analysis</span></label><textarea ref={storyLiveAreaRef} onWheel={()=>{storyLiveLastActivityRef.current=Date.now();}} onPointerDown={()=>{storyLiveLastActivityRef.current=Date.now();}} onKeyDown={()=>{storyLiveLastActivityRef.current=Date.now();}} id="movie-story-live" readOnly value={storyLiveText} rows={6} placeholder="Waiting for the first tokens from the model…" spellCheck={false} style={{height:"16vh",fontFamily:"monospace",fontSize:12,resize:"vertical",whiteSpace:"pre-wrap",color:"#22c55e"}} /></div>}</section>
        {(project.story_analyses||[]).map((a)=>/*#__PURE__*/<section className="movie-card" key={a.analysis_id}><small>{a.analysis_id} · {new Date(a.created_at).toLocaleString()} · REVIEW</small><h2>{displayStoryValue(a.result.synopsis)||"Story analysis"}</h2><p><b>Genre:</b> {displayStoryValue(a.result.genre)} · <b>Themes:</b> {displayStoryValue(a.result.themes)}</p><div className="movie-stats">{["characters","locations","objects","scenes","events","dialogue","continuity_issues"].map(k=><div key={k}><b>{Array.isArray(a.result[k])?a.result[k].length:0}</b><span>{k.replace(/_/g," ")}</span></div>)}</div><details className="movie-screenplay"><summary>Full extraction and source evidence</summary><pre>{JSON.stringify(a.result,null,2)}</pre></details><details className="movie-screenplay"><summary>Original source text</summary><pre>{a.source_text}</pre></details></section>)}
        {project.screenplay&&/*#__PURE__*/<section className="movie-card"><h2>Current screenplay</h2><p>{project.screenplay.synopsis}</p><details className="movie-screenplay"><summary>Read screenplay text</summary><pre>{project.screenplay.screenplay_text}</pre></details></section>}</>
      {tab==="Scene & Shot Planner"&&...}
      {tab==="Continuity Manager"&&...}
      {tab==="Character Bible"&&...}
      {tab==="Character Reference Studio"&&...}
      {tab==="Costume Library"&&...}
      {tab==="Identity Lock & Approval"&&...}
      {tab==="Location & Object Bible"&&...}
    </main>
  );
  return <>{tabContent}{newMovieOpen&&/*#__PURE__*/<div className="movie-modal-scrim" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget&&!busy}setNewMovieOpen(false);}}><section className="movie-create-dialog" role="dialog" aria-modal="true" aria-labelledby="movie-create-title"><button className="movie-dialog-close" aria-label="Close" disabled={busy} onClick={()=>setNewMovieOpen(false)}>×</button><div className="movie-dialog-icon">🎬</div><div className="movie-eyebrow">NEW PRODUCTION</div><h2 id="movie-create-title">Create a movie</h2><p>Start with a title. Your character bible and approved identity references will stay attached to this production.</p><form onSubmit={e=>{e.preventDefault();void createMovie();}}><label htmlFor="movie-title-input">Movie title</label><input id="movie-title-input" autoFocus maxLength={120} placeholder="e.g. The Last Monsoon" value={newMovieTitle} onChange={e=>setNewMovieTitle(e.target.value)} /><div className="movie-dialog-error">{error&&newMovieOpen?error:""}</div><div className="movie-dialog-actions"><button type="button" disabled={busy} onClick={()=>setNewMovieOpen(false)}>Cancel</button><button className="primary" type="submit" disabled={busy||!newMovieTitle.trim()}>{busy?"Creating…":"Create movie"}</button></div></form></section></div>}{previewAsset&&/*#__PURE__*/<div className="movie-preview-scrim" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget}setPreviewAsset(null);}}><section className="movie-preview-dialog" role="dialog" aria-modal="true" aria-label="Keyframe preview"><button className="movie-preview-close" onClick={()=>setPreviewAsset(null)} aria-label="Close preview">×</button><img src={`/api/movie/shot-assets/${encodeURIComponent(previewAsset.asset_id)}/media`} alt={`${previewAsset.shot_id} keyframe v${previewAsset.version}`}/><div><b>{previewAsset.shot_id} · Keyframe v{previewAsset.version}</b><span>{previewAsset.status} · {previewAsset.workflow} · {previewAsset.model}</span></div></section></div>}</>}</>
}