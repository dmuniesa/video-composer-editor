import { useCallback, useRef } from 'react'

/**
 * Reveal-on-scroll for the home page. Attach the returned ref to an element
 * that also carries the `.reveal` class (single block) or `.stagger` class
 * (a container whose children animate in sequence via the `--i` custom prop).
 * When the element scrolls into view it gets the `reveal-in` class, which the
 * CSS in index.css transitions from hidden to shown.
 *
 * Uses a CALLBACK ref (not useRef + useEffect) on purpose: the home page's
 * "Recent projects" grid mounts only after its data loads asynchronously, so a
 * mount-time effect would run before the element exists and never observe it.
 * A callback ref fires whenever the element actually attaches — including after
 * an async load — so the observer is always wired up.
 *
 * Honors prefers-reduced-motion: if reduced motion is enabled (or the browser
 * lacks IntersectionObserver) the element is shown immediately, so content is
 * never stuck hidden.
 *
 * Usage:
 *   const ref = useReveal()
 *   <div ref={ref} className="reveal">…</div>
 *   <ul ref={ref} className="stagger">{items.map((x,i)=>(<li style={{'--i':i} as CSSProperties}>…</li>))}</ul>
 */
export function useReveal<T extends HTMLElement = HTMLDivElement>() {
  const ioRef = useRef<IntersectionObserver | null>(null)

  const ref = useCallback((el: T | null) => {
    // Clean up the previous observer (runs on unmount / before a new attach).
    ioRef.current?.disconnect()
    ioRef.current = null
    if (!el) return

    const reduce =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduce || typeof IntersectionObserver === 'undefined') {
      el.classList.add('reveal-in')
      return
    }

    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            el.classList.add('reveal-in')
            io.disconnect()
          }
        }
      },
      { threshold: 0.15, rootMargin: '0px 0px -40px 0px' },
    )
    io.observe(el)
    ioRef.current = io
  }, [])

  return ref
}
