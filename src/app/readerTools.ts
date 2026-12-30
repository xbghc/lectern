const DISMISS_DISTANCE = 32;
const DRAG_SLOP = 6;
const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export interface SheetDragDismissOptions {
  /** Surfaces that accept a downward drag-to-dismiss gesture. */
  surfaces: HTMLElement[];
  /** Subset of surfaces where a plain tap/click also dismisses (e.g. a pill handle). */
  tapTargets?: HTMLElement[];
  /** Optional sheet element that tracks `--sheet-drag-y` during downward drag. */
  sheet?: HTMLElement;
  isOpen: () => boolean;
  onDismiss: () => void;
}

/**
 * Downward drag-to-dismiss confined to explicit handle/header surfaces,
 * with live drag tracking and click-through suppression onto underlying text.
 */
export function bindSheetHandleDismiss(options: SheetDragDismissOptions) {
  const { surfaces, tapTargets = [], sheet, isOpen, onDismiss } = options;
  const doc = surfaces[0]!.ownerDocument;
  const tapSet = new Set<HTMLElement>(tapTargets);
  let drag: { id: number; x: number; y: number; target: HTMLElement } | null = null;
  let suppressClick = false;

  const reducedMotion = (): boolean =>
    Boolean(doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  const setDragOffset = (px: number): void => {
    if (!sheet) return;
    if (px > 0 && !reducedMotion()) sheet.style.setProperty('--sheet-drag-y', `${Math.round(px)}px`);
    else sheet.style.removeProperty('--sheet-drag-y');
  };

  const reset = (): void => {
    const active = drag;
    drag = null;
    setDragOffset(0);
    if (active && active.target.hasPointerCapture?.(active.id)) {
      active.target.releasePointerCapture(active.id);
    }
  };

  const onPointerStart = (): void => { suppressClick = false; };
  const makePointerDown = (surface: HTMLElement) => (event: PointerEvent): void => {
    if (!isOpen() || event.button !== 0 || event.isPrimary === false) return;
    // Let dedicated child buttons (e.g. `#sheet-close` inside `#sheet-head`) receive normal clicks.
    if (!tapSet.has(surface)) {
      const interactive = (event.target as Element | null)?.closest('button, a, input, select, textarea, [tabindex="0"]');
      if (interactive && interactive !== surface) return;
    }
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, target: surface };
    surface.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent): void => {
    if (!drag || drag.id !== event.pointerId) return;
    const x = event.clientX - drag.x, y = event.clientY - drag.y;
    if (Math.hypot(x, y) >= DRAG_SLOP) suppressClick = true;
    if (y > 0 && y > Math.abs(x)) setDragOffset(y);
    else setDragOffset(0);
    if (y >= DISMISS_DISTANCE && y > Math.abs(x)) {
      event.preventDefault();
      reset();
      onDismiss();
    }
  };
  const onPointerEnd = (event: PointerEvent): void => {
    if (drag?.id === event.pointerId) reset();
  };
  const onTapClick = (): void => {
    if (!suppressClick && isOpen()) onDismiss();
  };
  const onDocClick = (event: MouseEvent): void => {
    // Dragging the handle is not a click. Suppress the gesture's synthesized
    // click even if closing the sheet retargets it to the article underneath.
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const listeners = surfaces.map(surface => {
    const down = makePointerDown(surface);
    surface.addEventListener('pointerdown', down);
    surface.addEventListener('pointermove', onPointerMove);
    surface.addEventListener('pointerup', onPointerEnd);
    surface.addEventListener('pointercancel', onPointerEnd);
    if (tapSet.has(surface)) surface.addEventListener('click', onTapClick);
    return { surface, down };
  });
  doc.addEventListener('pointerdown', onPointerStart, true);
  doc.addEventListener('click', onDocClick, true);

  return {
    reset,
    dispose(): void {
      reset();
      for (const { surface, down } of listeners) {
        surface.removeEventListener('pointerdown', down);
        surface.removeEventListener('pointermove', onPointerMove);
        surface.removeEventListener('pointerup', onPointerEnd);
        surface.removeEventListener('pointercancel', onPointerEnd);
        if (tapSet.has(surface)) surface.removeEventListener('click', onTapClick);
      }
      doc.removeEventListener('pointerdown', onPointerStart, true);
      doc.removeEventListener('click', onDocClick, true);
    },
  };
}

export interface ReadingToolsOptions {
  dialog: HTMLDialogElement;
  handle: HTMLButtonElement;
  heading: HTMLElement;
  trigger: HTMLButtonElement;
  fallbackFocus: HTMLElement;
  beforeOpen: () => void;
}

/** A single tool sheet, with dismissal gestures confined to its handle. */
export function setupReadingTools(options: ReadingToolsOptions) {
  const { dialog, handle, heading, trigger, fallbackFocus, beforeOpen } = options;
  const doc = dialog.ownerDocument;
  const host = doc.defaultView!;
  let active = false;
  let restoreScroll = true;
  let previousFocus: HTMLElement | null = null;
  let position = { left: 0, top: 0 };

  const restorePosition = (): void => {
    if (host.scrollX !== position.left || host.scrollY !== position.top) host.scrollTo({ ...position, behavior: 'instant' });
  };
  const finishClose = (): void => {
    if (!active || dialog.open) return;
    active = false;
    handleDismiss.reset();
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreScroll) restorePosition();
    // A handoff to another modal owns focus. The appearance toolbar is already
    // closed, so its former button is not a usable focus restoration target.
    if (doc.querySelector('dialog[open], [role="dialog"]:not(dialog):not([hidden])')) return;
    const target = previousFocus?.isConnected && !previousFocus.closest('[hidden], [inert], dialog:not([open])')
      ? previousFocus : fallbackFocus;
    target.focus({ preventScroll: true });
  };
  const close = (settings: { restoreScroll?: boolean } = {}): void => {
    if (!dialog.open) return;
    restoreScroll = settings.restoreScroll !== false;
    dialog.close();
    // Complete before the caller opens a child panel or jumps to a bookmark.
    // Native close events are queued and must not restore the old position later.
    finishClose();
  };
  const open = (): void => {
    if (dialog.open) return;
    previousFocus = doc.activeElement as HTMLElement | null;
    position = { left: host.scrollX, top: host.scrollY };
    restoreScroll = true;
    beforeOpen();
    active = true;
    dialog.showModal();
    trigger.setAttribute('aria-expanded', 'true');
    heading.focus({ preventScroll: true });
    restorePosition();
  };
  const handleDismiss = bindSheetHandleDismiss({
    surfaces: [handle],
    tapTargets: [handle],
    sheet: dialog,
    isOpen: () => dialog.open,
    onDismiss: () => close(),
  });
  const onBackdrop = (event: MouseEvent): void => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) close();
  };
  const onCancel = (event: Event): void => { event.preventDefault(); close(); };

  dialog.addEventListener('click', onBackdrop);
  dialog.addEventListener('cancel', onCancel);
  dialog.addEventListener('close', finishClose);

  return {
    open, close,
    dispose(): void {
      handleDismiss.dispose();
      dialog.removeEventListener('click', onBackdrop);
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', finishClose);
    },
  };
}

export interface ArticleSheetOptions {
  sheet: HTMLElement;
  backdrop: HTMLElement;
  handle: HTMLElement;
  header?: HTMLElement;
  closeButton: HTMLButtonElement;
  heading?: HTMLElement;
  trigger?: HTMLButtonElement;
  fallbackFocus: HTMLElement;
  inertTargets?: HTMLElement[];
  beforeOpen?: () => void;
  onClose?: () => void;
}

/**
 * Accessible modal bottom sheet for `#sheet` ("Words from this article"),
 * providing handle/header drag-to-dismiss, backdrop tap/swipe/wheel dismissal,
 * Escape-to-close, Tab focus trapping, background inert isolation, and scroll/focus restoration.
 */
export function setupArticleSheet(options: ArticleSheetOptions) {
  const {
    sheet, backdrop, handle, header, closeButton, heading,
    trigger, fallbackFocus, inertTargets = [], beforeOpen, onClose,
  } = options;
  const doc = sheet.ownerDocument;
  const host = doc.defaultView!;
  let previousFocus: HTMLElement | null = null;
  let position = { left: 0, top: 0 };
  let priorInert: Array<{ el: HTMLElement; inert: boolean }> = [];
  let backdropTouch: { id: number; y: number } | null = null;
  let wheelDistance = 0;
  let lastWheel = 0;

  const isOpen = (): boolean => !sheet.hidden;
  const restorePosition = (): void => {
    if (host.scrollX !== position.left || host.scrollY !== position.top) host.scrollTo({ ...position, behavior: 'instant' });
  };
  const close = (): void => {
    if (sheet.hidden) return;
    handleDismiss.reset();
    backdropTouch = null;
    sheet.hidden = true;
    backdrop.hidden = true;
    for (const item of priorInert) item.el.inert = item.inert;
    priorInert = [];
    trigger?.setAttribute('aria-expanded', 'false');
    onClose?.();
    restorePosition();
    if (doc.querySelector('dialog[open]')) return;
    const target = previousFocus?.isConnected && !previousFocus.closest('[hidden], [inert], dialog:not([open])')
      ? previousFocus : fallbackFocus;
    target.focus({ preventScroll: true });
  };
  const open = (): void => {
    if (!sheet.hidden) return;
    const candidate = doc.activeElement as HTMLElement | null;
    previousFocus = candidate && candidate !== doc.body && candidate !== doc.documentElement ? candidate : null;
    position = { left: host.scrollX, top: host.scrollY };
    beforeOpen?.();
    priorInert = inertTargets.map(el => {
      const was = Boolean(el.inert);
      el.inert = true;
      return { el, inert: was };
    });
    sheet.hidden = false;
    backdrop.hidden = false;
    trigger?.setAttribute('aria-expanded', 'true');
    (heading ?? sheet).focus({ preventScroll: true });
    restorePosition();
  };

  const surfaces = header && header !== handle ? [handle, header] : [handle];
  const handleDismiss = bindSheetHandleDismiss({
    surfaces,
    tapTargets: [handle],
    sheet,
    isOpen,
    onDismiss: close,
  });

  const onBackdropClick = (): void => close();
  const onCloseClick = (): void => close();
  const onTouchStart = (event: TouchEvent): void => {
    const first = event.touches[0];
    backdropTouch = event.touches.length === 1 && first ? { id: first.identifier, y: first.clientY } : null;
  };
  const onTouchMove = (event: TouchEvent): void => {
    const current = event.touches[0];
    if (!current || !backdropTouch || event.touches.length !== 1 || current.identifier !== backdropTouch.id) {
      backdropTouch = null;
      return;
    }
    if (Math.abs(current.clientY - backdropTouch.y) >= DISMISS_DISTANCE) {
      backdropTouch = null;
      close();
    }
  };
  const onTouchEnd = (): void => { backdropTouch = null; };
  const onBackdropWheel = (event: WheelEvent): void => {
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? host.innerHeight : 1);
    if (event.ctrlKey || !delta) return;
    if (event.timeStamp - lastWheel > 200 || Math.sign(delta) !== Math.sign(wheelDistance)) wheelDistance = 0;
    lastWheel = event.timeStamp;
    wheelDistance += delta;
    if (Math.abs(wheelDistance) >= DISMISS_DISTANCE) {
      wheelDistance = 0;
      close();
    }
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (sheet.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = [...sheet.querySelectorAll<HTMLElement>(FOCUSABLE)]
      .filter(el => !el.closest('[hidden], [inert]'));
    const first = controls[0], last = controls.at(-1);
    const active = doc.activeElement as HTMLElement | null;
    if (!first) {
      event.preventDefault();
      sheet.focus({ preventScroll: true });
    } else if (!active || !sheet.contains(active) || active === sheet || active === heading) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus({ preventScroll: true });
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last?.focus({ preventScroll: true });
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first?.focus({ preventScroll: true });
    }
  };

  backdrop.addEventListener('click', onBackdropClick);
  backdrop.addEventListener('touchstart', onTouchStart, { passive: true });
  backdrop.addEventListener('touchmove', onTouchMove, { passive: true });
  backdrop.addEventListener('touchend', onTouchEnd, { passive: true });
  backdrop.addEventListener('touchcancel', onTouchEnd, { passive: true });
  backdrop.addEventListener('wheel', onBackdropWheel, { passive: true });
  closeButton.addEventListener('click', onCloseClick);
  doc.addEventListener('keydown', onKeyDown);

  return {
    open,
    close,
    isOpen,
    dispose(): void {
      handleDismiss.dispose();
      backdrop.removeEventListener('click', onBackdropClick);
      backdrop.removeEventListener('touchstart', onTouchStart);
      backdrop.removeEventListener('touchmove', onTouchMove);
      backdrop.removeEventListener('touchend', onTouchEnd);
      backdrop.removeEventListener('touchcancel', onTouchEnd);
      backdrop.removeEventListener('wheel', onBackdropWheel);
      closeButton.removeEventListener('click', onCloseClick);
      doc.removeEventListener('keydown', onKeyDown);
    },
  };
}
