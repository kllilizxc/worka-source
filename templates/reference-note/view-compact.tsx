import {NoteGuidance, NoteIcon, useNote, useUi} from "@realiz3r/worka-react";
import {ui} from "./messages";

export default function Compact() {
  const {config, metadata, host, layout} = useNote<typeof import("./actions")>();
  const t = useUi(ui);
  const data = {title: metadata.name, resources: config.resources ?? []};
  // Only whole rows: header, footer and padding take about 98px, each row 38px.
  const compactRows = Math.max(1, Math.min(4, Math.floor(((layout.maxHeight || 222) - 96) / 38)));
  // Compact: the note's own palette accent (not a fixed green), rows that fill the card, and a footer pinned to the bottom edge.
  return <section style={{height:'100dvh', display:'flex', flexDirection:'column', padding:'16px 16px 12px', background:'var(--background)', borderRadius:16, color:'var(--foreground)', fontFamily:'var(--font-family)', minWidth:0, boxSizing:'border-box', overflow:'hidden'}}>
    <div style={{display:'flex', alignItems:'center', gap:10, minWidth:0}}>
      <div style={{width:30, height:30, borderRadius:9, background:'var(--accent)', color:'var(--primary)', display:'grid', placeItems:'center', flexShrink:0}}>
        <NoteIcon icon={metadata.icon} size={16} />
      </div>
      <div style={{minWidth:0}}>
        <strong style={{display:'block', fontSize:14, fontWeight:650, letterSpacing:'-0.01em', color:'var(--foreground)', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap'}}>{data.title || t("知识库")}</strong>
        <div style={{fontSize:12, color:'var(--muted-foreground)', marginTop:1, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap'}}>{t.rich("知识与规范 · 本机原文")}</div>
      </div>
    </div>
    {!data.resources.length && <NoteGuidance title={t("添加你的第一份资料")} description={t("登记本机文档或资料目录，直接阅读原文。")} action={{label:t("添加资料"),onPress:()=>host.openNote(metadata.id)}}/>}
    <div style={{display:'flex', flexDirection:'column', gap:2, marginTop:12, flex:1, minHeight:0, overflow:'hidden'}}>
      {data.resources.slice(0,compactRows).map(item => (
        <div key={item.path} style={{display:'flex', gap:10, alignItems:'center', fontSize:13, padding:'8px 10px', borderRadius:10, background:'var(--card)', color:'var(--foreground)', minWidth:0}}>
          <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="var(--primary)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{flexShrink:0}}>
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="16" y1="13" x2="8" y2="13" />
            <line x1="16" y1="17" x2="8" y2="17" />
          </svg>
          <span style={{overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', flex:1, fontWeight:500}}>{item.title}</span>
        </div>
      ))}
    </div>
    {data.resources.length > 0 && <div style={{display:'flex', justifyContent:'space-between', alignItems:'center', fontSize:12, color:'var(--muted-foreground)', paddingTop:10, flexShrink:0}}>
      <span>{data.resources.length > compactRows ? t("共 {p0} 份资料，还有 {p1} 份", { p0: data.resources.length, p1: data.resources.length - compactRows }) : t("{p0} 份资料", { p0: data.resources.length })}</span>
      <span>{t.rich("展开阅读 ↗")}</span>
    </div>}
  </section>;

}
