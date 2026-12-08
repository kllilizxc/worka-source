/** Content-sized model collapse for the composer's two control groups. */

/**
 * Collapse the model text only when the expanded controls cannot share a line.
 * The model seat consumes the row's inherited display variables; wrapping remains
 * available when even the icon cannot fit. Only width/content changes remeasure
 * expanded demand; the compact row's own height changes must not feed back.
 * @param row - Composer control row with its leading and trailing groups.
 * @returns Disconnect the layout observers and font listener.
 */
export function observeControlRow(row: HTMLElement): () => void {
  let availableWidth = -1
  let typography = ''
  let frame = 0
  const resized = (): void => {
    const style = getComputedStyle(row)
    const width = row.getBoundingClientRect().width
    const font = `${style.font} ${style.columnGap} ${style.paddingLeft} ${style.paddingRight}`
    if (width === availableWidth && font === typography) return
    // Switching model text can change this observed row's height. Commit it
    // outside ResizeObserver delivery so wrapping cannot defer a layout loop.
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure() })
  }
  const measure = (): void => {
    // Always measure expanded demand, including text changed while collapsed.
    row.removeAttribute('data-model-compact')
    const style = getComputedStyle(row)
    availableWidth = row.getBoundingClientRect().width
    typography = `${style.font} ${style.columnGap} ${style.paddingLeft} ${style.paddingRight}`
    const available = availableWidth
      - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const widths = Array.from(row.children, child => child.getBoundingClientRect().width)
      .filter(width => width > 0)
    const needed = widths.reduce((sum, width) => sum + width, 0)
      + Math.max(0, widths.length - 1) * parseFloat(style.columnGap)
    row.toggleAttribute('data-model-compact', needed > available)
  }
  const resize = new ResizeObserver(resized)
  resize.observe(row)
  const mutation = new MutationObserver(measure)
  mutation.observe(row, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ['hidden'],
  })
  const fonts = document.fonts
  fonts.addEventListener('loadingdone', measure)
  measure()
  return () => {
    cancelAnimationFrame(frame)
    resize.disconnect()
    mutation.disconnect()
    fonts.removeEventListener('loadingdone', measure)
  }
}
