try {
  const saved = localStorage.getItem('dsh-workstation-theme')
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved
  }
} catch {}
