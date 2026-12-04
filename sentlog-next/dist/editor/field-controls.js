/* The field screen owns one document. The parent manages the project and storage. */
(() => {
  window.arkNumberDrawingForOutput = draft => {
    rebuildNumberingState(draft);
    return draft;
  };
  const ledger = document.getElementById('arkLedger');
  ledger.onclick = async () => {
    if (!activeDrawingId) return;
    const current = getDrawingMeta(activeProjectId, activeDrawingId);
    try {
      ledger.disabled = true;
      const groupId = SentlogDrawingGroups.groupId(current);
      const group = SentlogDrawingGroups.groupsForProject(getProject()).find(item => item.id === groupId);
      if (!group) throw new Error('写真台帳の図面を特定できません。');
      await ArkField.prepareExport(group.sheets.map(sheet => sheet.id));
      await SentlogPhotoLedger.open(activeProjectId, groupId);
    } catch (error) { showError(error.message); }
    finally { ledger.disabled = false; }
  };
  document.getElementById('arkPdf').onclick = () => SentlogDrawingExport.open();
})();
