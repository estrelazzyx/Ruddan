(() => {
  const draft = document.getElementById('draft-marker');
  document.title = draft?.dataset.scoped === 'ok' && draft.value === 'temporary unsent message'
    ? 'ruddan-check-preserved' : 'ruddan-check-lost';
})();
