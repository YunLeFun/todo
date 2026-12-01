(() => {
  try {
    const stored = localStorage.getItem('vueuse-color-scheme')
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    const theme = stored === 'dark' || (stored !== 'light' && prefersDark)
      ? 'dark'
      : 'light'
    const root = document.documentElement
    root.classList.remove('light', 'dark')
    root.classList.add(theme)
  }
  catch {
    // Ignore storage access restrictions in private browsing modes.
  }
})()
