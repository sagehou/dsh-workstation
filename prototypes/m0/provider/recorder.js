// Runs in a CDP isolated world. Capture structure and actions without reading
// input values, printable keys, element text, or URL paths.
(() => {
  if (globalThis.__workstationRecorderInstalled) return
  globalThis.__workstationRecorderInstalled = true

  function describe(element) {
    const path = []
    let node = element
    while (node instanceof Element && path.length < 8) {
      const tag = node.localName
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(tag)) break
      let index = 1
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++
      path.unshift(tag + ':nth-child(' + index + ')')
      node = node.parentElement
    }
    return path.join(' > ')
  }

  const opts = { capture: true, passive: true }
  let lastScroll = -500
  const keys = new Set(['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Delete'])
  for (const type of ['click', 'dblclick', 'input', 'change', 'submit', 'keydown', 'scroll']) {
    document.addEventListener(type, event => {
      if (!event.isTrusted || (type === 'keydown' && !keys.has(event.key))) return
      if (type === 'scroll') {
        const now = performance.now()
        if (now - lastScroll < 500) return
        lastScroll = now
      }
      globalThis.__workstationRecord(JSON.stringify({
        event: type, origin: location.origin, selector: describe(event.target),
        key: type === 'keydown' ? event.key : undefined,
      }))
    }, opts)
  }
})()
