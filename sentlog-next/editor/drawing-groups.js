/* Sentlog v1.71: drawing numbers (groups) containing multiple drawing sheets.
 * Existing drawings migrate in place to one-sheet groups without changing any
 * drawing IDs, saved annotations, PDFs or photos.
 */
(function(root){
  'use strict';

  const GROUP_VERSION=1;
  const WORKSPACE_KEY='surveyFieldNoteWorkspaceV1';
  let pendingGroupId=null;
  let sheetUi=null;

  function groupId(d){return String(d?.groupId||d?.id||'');}
  function groupName(d){return String(d?.groupName||d?.name||'図面');}
  function sheetName(d){return String(d?.sheetName||d?.name||d?.fileName||'図面');}
  const isTrashed=d=>Number(d?.deletedAt)>0;
  function sortSheets(items){
    return [...(items||[])].sort((a,b)=>(Number(a.sheetOrder)||999999)-(Number(b.sheetOrder)||999999)||
      (Number(a.createdAt)||0)-(Number(b.createdAt)||0)||String(a.id).localeCompare(String(b.id)));
  }
  function groupsForProject(project){
    const map=new Map();
    for(const d of project?.drawings||[]){
      if(isTrashed(d))continue;
      const id=groupId(d);if(!id)continue;
      let g=map.get(id);
      if(!g){g={id,name:groupName(d),sheets:[],updatedAt:0};map.set(id,g);}
      g.sheets.push(d);g.updatedAt=Math.max(g.updatedAt,Number(d.updatedAt)||0);
      if(d.groupName)g.name=d.groupName;
    }
    return [...map.values()].map(g=>({...g,sheets:sortSheets(g.sheets)}));
  }

  root.SentlogDrawingGroups = { groupId, groupName, sheetName, sortSheets, groupsForProject };
})(typeof window === 'undefined' ? globalThis : window);
