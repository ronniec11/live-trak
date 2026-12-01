import { useEffect, useRef, useState } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { supabase } from '../lib/supabase'
import OpenSeadragon from 'openseadragon'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import { buildTileSource, TILE_BASE_SCALE } from '../lib/tileGenerator'
import { enqueueSessionOp, isNetworkError, syncPendingOps, getPendingOps, cancelOpsForSession } from '../lib/offlineSync'
import { getCachedPage, getCachedProject, getCachedTilesForPage, buildOfflineTileSource, stitchTilesToImage } from '../lib/offlineCache'
import { resolveStorageUrl, resolveStorageUrlMap } from '../lib/storageUrls'
import { limitError, limitsForPlan, orgIsUnlimited } from '../lib/planLimits'
import ProfileModal from '../components/ProfileModal'
import './Canvas.css'

// Module-level (not per-render) — the device doesn't change mid-session, and
// this needs to be readable from the sidebar's JSX className below, not just
// from inside the big canvas-setup effect further down (which does its own,
// separate isSafari/isIPad check for unrelated reasons — memory limits,
// decode timing — so it's left alone rather than wired to this constant).
const IS_IPAD = /iPad|Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1

// NOTE: Run this migration in Supabase SQL editor before using count tool:
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS count_data jsonb DEFAULT '[]';
//
// NOTE: Run this migration to enable crew size / hours worked, asked for in
// the Save Session dialog and editable later via the session edit modal
// (used by the production tracking report — see src/pages/Reports.jsx):
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS crew_size integer;
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS hours_worked numeric;
//
// NOTE: Run this migration to enable overriding the Total Hours shown in
// those same dialogs (defaults to crew_size x hours_worked, editable to
// account for real-world attendance irregularities, e.g. someone leaving
// early) — see supabase-migration-session-total-hours.sql:
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS total_hours numeric;
//
// NOTE: Run this migration to enable the Linear Footage tool:
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS lf numeric;
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS lf_data jsonb;
// lf is the session's total linear footage (denormalized, like sf/count);
// lf_data holds {w, h, lines: [{points, color}, ...]} — same cross-device
// rescaling shape as count_data.
//
// NOTE: Run this migration to enable completion photos, addable from the
// Save Session dialog and editable later via the session edit modal:
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS photos jsonb DEFAULT '[]';
// photos is an array of public Storage URLs (uploaded to the floor-plans
// bucket next to the session's hl/pen canvas snapshots — see
// uploadPhotosToStorage), not inlined image data.
//
// NOTE: Run this migration to enable the Text tool:
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS text_data jsonb DEFAULT '[]';
// text_data holds {w, h, labels: [{id, minX, minY, maxX, maxY, text, color, fontSize}, ...]} —
// same cross-device rescaling shape as count_data/lf_data (each label is a
// drag-sized box, like Rectangle, not a bare point) — fontSize is in the
// same image-space px as the bounds, so it rescales right along with them.
//
// NOTE: Run this migration to enable per-page units of measure — a page's
// own unit_of_measure (SF/LF/each) + daily_target/total_target, set from
// its Sheet Settings (ScopeDetail.jsx), override the scope-level target for
// that page specifically — see supabase-migration-page-uom.sql:
// ALTER TABLE public.pages ADD COLUMN IF NOT EXISTS unit_of_measure text DEFAULT 'SF';
// ALTER TABLE public.pages ADD COLUMN IF NOT EXISTS daily_target numeric;
// ALTER TABLE public.pages ADD COLUMN IF NOT EXISTS total_target numeric;
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS unit_of_measure text;
// sessions.unit_of_measure records which unit was active on the page at
// save time (denormalized, same reasoning as sf/lf/count_data already
// being saved regardless of which tool was used) — it isn't read back by
// this file today, but is there for reports/exports that may want it
// without re-joining pages.
//
// NOTE: Run this migration to enable per-session categories — tagging a
// session with one of the tags already attached to its page (Sheet
// Settings), so a sheet that's really several separately-tracked parts
// (e.g. a data hall's Cold Aisle vs. Hot Aisle, or a floor split between
// Wood and Tile) can isolate/filter the canvas and break out progress by
// category instead of one flat total for the whole sheet — see
// supabase-migration-session-category-tag.sql:
// ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS tag_id uuid REFERENCES public.tags ON DELETE SET NULL;

const COLORS = [
  '#facc15','#4ade80','#60a5fa','#f97316','#f472b6','#a78bfa',
  '#ef4444','#06b6d4','#84cc16','#f59e0b','#ffffff','#64748b',
  '#14b8a6','#6366f1','#fb7185','#d946ef',
  '#000000','#ff0000','#7f1d1d','#1e3a8a','#166534','#a16207','#6b21a8','#db2777',
]
// Category chips/badges (page tags used as session categories) get a color
// of their own, deterministic per tag id — distinct from COLORS above
// (that's what was actually painted; a category is a separate dimension
// and would be confusing sharing the same swatches/meaning).
const CATEGORY_COLORS = [
  '#f59e0b','#3b82f6','#ec4899','#10b981','#8b5cf6','#f43f5e','#06b6d4','#84cc16',
]
function categoryColor(tagId) {
  if (!tagId) return '#9ca3af'
  let h = 0
  for (let i = 0; i < tagId.length; i++) h = (h * 31 + tagId.charCodeAt(i)) >>> 0
  return CATEGORY_COLORS[h % CATEGORY_COLORS.length]
}
// Sentinel for the category filter's "Uncategorized" chip — stands in for
// a session's null tagId (a real tag id, being a uuid, never collides with it).
const UNCATEGORIZED = '__uncategorized__'
const SCALES = {
  '1:1':{n:1,d:1/12},'1:32':{n:1/32,d:1},'3:64':{n:3/64,d:1},
  '1:16':{n:1/16,d:1},'3:32':{n:3/32,d:1},'1:8':{n:1/8,d:1},
  '3:16':{n:3/16,d:1},'1:4':{n:1/4,d:1},'3:8':{n:3/8,d:1},
  '1:2':{n:1/2,d:1},'3:4':{n:3/4,d:1},'1:0':{n:1,d:1},'1.5:0':{n:1.5,d:1}
}
const DAY_COLORS = [
  '#facc15','#4ade80','#60a5fa','#f97316','#f472b6',
  '#a78bfa','#ef4444','#06b6d4','#84cc16','#fb923c',
  '#e879f9','#34d399','#f87171','#38bdf8','#fbbf24',
]

export default function Canvas() {
  const { pageId } = useParams()
  const { user, profile } = useAuth()
  const navigate = useNavigate()
  // Only the initial fallback now — set once from this page's own load
  // fetch (see init(), which also needs the plain userProfile variable for
  // other things below). The live source of truth for what's actually
  // rendered is AuthContext's own `profile` (headerProfile below): it's
  // already kept current everywhere else in the app (Navbar, Team, etc.),
  // including the moment ProfileModal saves a change — canvasProfile on its
  // own never refreshed after that first fetch, so picking a new avatar
  // color here updated everywhere BUT the canvas header until now.
  const [canvasProfile, setCanvasProfile] = useState(null)
  const headerProfile = profile || canvasProfile
  const [showProfile, setShowProfile] = useState(false)
  // Hides the tool/sessions sidebar so the floor plan can use the full
  // screen width — no CSS transition on the width change (see the effect
  // below): the drawing canvases and the OpenSeadragon viewer both need
  // their pixel dimensions recalculated the instant the sidebar's width
  // actually changes (onResize, already wired to the window 'resize'
  // event for an actual window resize), and an animated width change
  // would mean guessing when the transition finishes to do that safely
  // instead of just reading the new size directly off the DOM.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)

  const wrapRef          = useRef(null)
  const planRef          = useRef(null)
  const hlRef            = useRef(null)
  const penRef           = useRef(null)
  const countRef         = useRef(null)   // count markers layer
  const drawRef          = useRef(null)
  const osdContainerRef  = useRef(null)   // OpenSeadragon deep-zoom viewer (tiled pages only)
  const cursorRingRef    = useRef(null)
  const textInputRef     = useRef(null)
  const calibStatusRef   = useRef(null)
  const zoomBarRef       = useRef(null)
  const uploadZoneRef    = useRef(null)
  const unsavedBadgeRef  = useRef(null)   // "Unsaved changes" indicator
  const offlineBadgeRef  = useRef(null)   // "N pending sync" indicator
  const offlineBadgeTextRef = useRef(null)
  const editBannerRef    = useRef(null)
  const editBannerTxtRef = useRef(null)
  // header
  const pageTitleRef     = useRef(null)
  const scaleSelectRef   = useRef(null)
  const customWrapRef    = useRef(null)
  const cNumerRef        = useRef(null)
  const cDenomRef        = useRef(null)
  const calibBtnRef      = useRef(null)
  const calibInfoRef     = useRef(null)
  const hdrSessionRef       = useRef(null)
  const hdrSessionLblRef    = useRef(null)
  const hdrTotalRef         = useRef(null)
  const hdrTotalLblRef      = useRef(null)
  const hdrPctRef           = useRef(null)
  const hdrFilterBoxRef     = useRef(null)   // "Showing" stat box — only visible once the page has tags
  const hdrFilterRef        = useRef(null)
  const hdrProgressFillRef  = useRef(null)
  const categoryFilterBarRef = useRef(null)   // category chip row — only populated when the page has tags attached
  // sidebar
  const btnHlRef         = useRef(null)
  const btnPenRef        = useRef(null)
  const btnErRef         = useRef(null)
  const btnCountRef      = useRef(null)   // count tool button
  const btnRectRef       = useRef(null)   // rectangle tool button
  const btnPolyRef       = useRef(null)   // polygon tool button
  const btnLFRef         = useRef(null)   // linear footage tool button
  const btnTextRef       = useRef(null)   // text tool button
  const brushRangeRef    = useRef(null)
  const brushValRef      = useRef(null)
  const colorGridRef     = useRef(null)
  const progressFillRef  = useRef(null)
  const totalSFsbRef     = useRef(null)
  const targetDisplayRef = useRef(null)
  const sbUnitSuffixRef  = useRef(null)
  const sessionListRef   = useRef(null)
  const emptyMsgRef      = useRef(null)
  const footerRef        = useRef(null)
  // ctx menu
  const ctxMenuRef       = useRef(null)
  const ctxColorsRef     = useRef(null)
  const ctxBrushRef      = useRef(null)
  const ctxBrushValRef   = useRef(null)
  const ctxBtnHlRef      = useRef(null)
  const ctxBtnPenRef     = useRef(null)
  const ctxBtnErRef      = useRef(null)
  // edit modal
  const editModalRef     = useRef(null)
  const editNameRef      = useRef(null)
  const editSFRef        = useRef(null)
  const editLFRef        = useRef(null)
  const editColorsRef    = useRef(null)
  const editCountRef     = useRef(null)
  const editCrewRef      = useRef(null)
  const editHoursRef     = useRef(null)
  const editTotalHoursRef = useRef(null)
  const editDateRef      = useRef(null)
  const editCategoryFieldRef = useRef(null) // wrapping field, shown only when the page has tags
  const editCategoryRef  = useRef(null)   // category <select>, only rendered when the page has tags
  const editPhotosRef    = useRef(null)   // thumbnail strip container
  const editPhotoInputRef = useRef(null)  // hidden <input type=file>
  // save session modal
  const saveModalRef     = useRef(null)
  const saveNameRef      = useRef(null)
  const saveDateRef      = useRef(null)
  const saveCrewRef      = useRef(null)
  const saveHoursRef     = useRef(null)
  const saveTotalHoursRef = useRef(null)
  const saveCategoryFieldRef = useRef(null) // wrapping field, shown only when the page has tags
  const saveCategoryRef  = useRef(null)   // category <select>, only rendered when the page has tags
  const savePhotosRef    = useRef(null)   // thumbnail strip container
  const savePhotoInputRef = useRef(null)  // hidden <input type=file>
  // history modal
  const histModalRef     = useRef(null)
  const calMonthLblRef   = useRef(null)
  const calGridRef       = useRef(null)
  const calDayPanelRef   = useRef(null)
  const calBarsRef       = useRef(null)
  const calLegendRef     = useRef(null)
  const reportModalRef   = useRef(null)
  const reportBodyRef    = useRef(null)
  const printBtnRef      = useRef(null)
  // sheet report setup modal (day/range/all-time + per-session picker)
  const reportSetupModalRef    = useRef(null)
  const reportScopeDayBtnRef   = useRef(null)
  const reportScopeRangeBtnRef = useRef(null)
  const reportScopeAllBtnRef   = useRef(null)
  const reportDayFieldRef      = useRef(null)
  const reportRangeFieldRef    = useRef(null)
  const reportDayInputRef      = useRef(null)
  const reportStartInputRef    = useRef(null)
  const reportEndInputRef      = useRef(null)
  const reportSessionListRef   = useRef(null)
  const reportGenerateBtnRef   = useRef(null)

  const api = useRef({})

  useEffect(() => {
    if (!user || !pageId) return

    const DPR = window.devicePixelRatio || 1
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent)
    const isIPad = /iPad|Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1
    // Each undo entry snapshots the FULL liveHl/livePen canvases via getImageData —
    // at full floor-plan resolution that's tens of MB per entry. 40 of those is
    // fine on desktop but can blow through Safari's tighter per-tab memory
    // budget on iPad after enough strokes, crashing the tab mid-drawing.
    const MAX_UNDO = (isSafari || isIPad) ? 8 : 40

    const wrap   = wrapRef.current
    const planEl = planRef.current
    const hlEl   = hlRef.current
    const penEl  = penRef.current
    const countEl = countRef.current
    const drawEl = drawRef.current
    const osdContainerEl = osdContainerRef.current
    if (!wrap || !planEl || !hlEl || !penEl || !countEl || !drawEl || !osdContainerEl) return

    const planCtx  = planEl.getContext('2d')
    const hlCtx    = hlEl.getContext('2d')
    const penCtx   = penEl.getContext('2d')
    const countCtx = countEl.getContext('2d')
    const drawCtx  = drawEl.getContext('2d')

    // ── RAF ───────────────────────────────────────────────────────────────────
    let rafId = 0
    function scheduleRedraw() {
      if (rafId) return
      rafId = requestAnimationFrame(() => { rafId = 0; redrawAll() })
    }

    // ── MUTABLE STATE ─────────────────────────────────────────────────────────
    let pages          = []
    let activePage     = null
    let osdViewer      = null
    let currentOsdTileSource = null
    let osdOverlayScale = 1
    let tool           = 'rect'
    let brushSize      = 20
    let activeColor    = '#facc15'
    let sessionCounter = 1
    let soloSession    = null
    let userProfile    = null   // fetched once in init()
    let dbProjectId    = null   // from page record
    const deletedSessionIds = new Set()

    // Photos — completion photos attached to a session. savePendingPhotos
    // holds Files picked in the Save Session dialog (uploaded once the
    // session is created, since it has no supabaseId until then).
    // editPendingPhotos/editKeptPhotoUrls split the edit modal's photos into
    // newly-picked Files vs. existing Storage URLs the user hasn't removed.
    let savePendingPhotos = []
    let editPendingPhotos = []
    let editKeptPhotoUrls = []
    // True once the person has typed directly into the Total Hours field
    // (vs. it just showing the crew x hours default) — while true, crew/hours
    // edits stop silently overwriting it, so an explicit override (e.g. one
    // crew member left early, so the true total is less than crew x hours)
    // sticks until the field is cleared or the modal is reopened.
    let saveTotalHoursTouched = false
    let editTotalHoursTouched = false

    let calibrating   = false
    let calibPt1      = null
    let calibMousePos = null

    let isPainting  = false
    let isPanning   = false
    let panStart    = {x:0, y:0}
    let lastPenPt   = null
    // Captured once at the start of a Highlight/Erase stroke — while shift
    // is held, every later point in that same stroke snaps to the nearest
    // 45° ray from THIS point (snapToAngle), not from whatever the last
    // sampled point was. Snapping against a moving "last point" instead
    // would fight normal hand wobble and re-pick a slightly different angle
    // on every pointermove sample, producing a jagged line instead of a
    // clean straight one — same reasoning Polygon/LF's own shift-snap
    // (snapToAngle against the previous vertex) already relies on a fixed
    // reference point rather than a moving one.
    let paintStrokeStartPt = null

    let cW = 0, cH = 0
    // Last real mouse position over the canvas (drawEl-local screen space),
    // updated on every onMove — see redrawAll()'s use of it below.
    let lastMouseScreenPos = null

    // Offscreen stroke canvases — full opacity; composited at 30% to screen
    let liveHlCanvas  = document.createElement('canvas')
    let liveHlCtx     = liveHlCanvas.getContext('2d')
    let livePenCanvas = document.createElement('canvas')
    let livePenCtx    = livePenCanvas.getContext('2d')
    let undoStack     = []

    // Count tool
    let liveCountMarkers = []   // {id, x, y, num, color} in image coords
    let hoveredMarkerId  = null
    let countSymbol = 'num'     // 'num' | 'check' | 'x'

    // Text tool — see "── TEXT TOOL ──" below for placement/editing.
    // {id, minX, minY, maxX, maxY, text, color, fontSize} in image coords —
    // a drag-sized box (like Rectangle), not a bare point, so its on-screen
    // size only ever changes because zoom changed it (proportionally, same
    // as everything else), never because of a stale point+fontSize combo.
    let liveTextLabels = []
    let textEditId = null        // id of the label currently open in textInputRef, or null when the editor is closed
    let textEditOrigText = null  // text.value when the editor opened — null means "brand new box" (Escape deletes it), otherwise Escape reverts to this
    let creatingTextBox = null   // {minX, minY, maxX, maxY} — in-progress drag-to-create box, not yet in liveTextLabels
    let textCreateFixed = null   // anchor corner (image coords) for the creation drag
    let textDragBoxId = null     // id of an existing box whose body was pressed — see onDown/onMove/onUp
    let textDragMoved = false    // did the press above turn into an actual drag (move) rather than a plain click (edit)?
    let textDragStart = null     // image-space point at mousedown, for computing the move delta
    let textDragOrig = null      // the box's bounds at mousedown, translated by the move delta
    let textDownScreenPos = null // screen-space point at mousedown, to tell a real drag from pointer jitter
    let textResizeBoxId = null   // id of an existing box whose corner handle was grabbed
    let textResizeFixed = null   // the OPPOSITE corner (image coords) — stays put while resizing, like Rectangle
    let hoveredTextBoxId = null  // which box's dashed outline/handles are currently shown — see onMove and drawMarkersLayer
    let textResizeOrig = null    // {minX, minY, maxX, maxY, fontSize} at mousedown, for computing the new font size from the height ratio
    let textLongPressTimer = null // touch-only: pending "delete this box" timer — see onTouchStart/onTouchMove/onTouchEnd
    let textRotateBoxId = null   // id of an existing box whose rotate handle was grabbed — see onDown/onMove/onUp

    // Rectangle tool — an active rect stays a live, adjustable shape (drag
    // corner handles to expand/collapse, drag inside to move) rather than
    // being rasterized immediately, so its SF can be tuned before it's
    // baked into liveHlCanvas. Coordinates are image-space, always
    // normalized (minX<=maxX, minY<=maxY).
    let activeRect    = null   // {minX, minY, maxX, maxY} | null
    let rectHandle    = null   // 'nw'|'ne'|'sw'|'se'|'move' | null
    let rectFixed     = null   // image-space anchor point for a corner drag
    let rectMoveStart = null   // image-space pointer position when a move-drag started
    let rectMoveOrig  = null   // activeRect snapshot when a move-drag started

    // Polygon tool — click to place each vertex (image-space); once closed
    // (either by clicking back on the first vertex, or by the pointer
    // leaving the canvas with >=3 points placed) it becomes a live,
    // adjustable shape exactly like the rectangle: drag a vertex handle to
    // reshape it, drag inside to move the whole thing, click outside to
    // bake it into liveHlCanvas.
    let activePoly    = null   // {points: [{x,y}, ...], closed: boolean} | null
    let polyDragMode  = null   // 'vertex' | 'move' | null
    let polyVertexIdx = null   // index into activePoly.points being dragged, when polyDragMode === 'vertex'
    let polyMoveStart = null   // image-space pointer position when a move-drag started
    let polyMoveOrig  = null   // activePoly.points snapshot when a move-drag started

    // Linear Footage tool — click to place each point of an open polyline
    // (image-space); tracked as data (like count markers), not rasterized —
    // LF is exact geometry (segment lengths / ppf), not a pixel count.
    // "Finished" (clicking the last point again, or the pointer leaving the
    // canvas with 2+ points placed) makes it a live, adjustable line exactly
    // like the polygon: drag a vertex handle to reshape it, drag the line
    // itself to move the whole thing, click away to commit it into
    // liveLFLines (the finished, saved-with-the-session lines for this
    // page — analogous to liveCountMarkers).
    let liveLFLines   = []     // [{id, points: [{x,y}, ...], color}, ...] in image coords
    let activeLFLine  = null   // {points: [{x,y}, ...], finished: boolean} | null
    let lfDragMode    = null   // 'vertex' | 'move' | null
    let lfVertexIdx   = null   // index into activeLFLine.points being dragged, when lfDragMode === 'vertex'
    let lfMoveStart   = null   // image-space pointer position when a move-drag started
    let lfMoveOrig    = null   // activeLFLine.points snapshot when a move-drag started

    // Copy/paste — Ctrl/Cmd+C copies whatever shape is currently active
    // (uncommitted) for rect/poly/lf, or the text box currently open for
    // editing; Ctrl/Cmd+V commits that active shape (same bake/commit call
    // setTool() already makes when you switch tools away from it — see its
    // own comment) and drops a new active shape cloned from the clipboard,
    // offset a bit so it's visibly a separate shape and immediately
    // grabbable to drag into place. Repeated Ctrl+V without an intervening
    // Ctrl+C cascades further from the last paste, not from the original
    // copy — same convention as Illustrator/PowerPoint.
    let shapeClipboard = null  // { tool: 'rect'|'poly'|'text'|'lf', ...tool-specific geometry, lastX, lastY } | null
    const PASTE_OFFSET = 24    // image-space px per paste step

    // Session composite cache
    let sessionsHL    = document.createElement('canvas')
    let sessionsPen   = document.createElement('canvas')
    let sessionsCount = document.createElement('canvas')
    let sessionsValid = false

    function invalidateSessions() { sessionsValid = false }

    function rebuildSessionsCache() {
      if (!activePage || !activePage.image) return
      // Belt-and-suspenders: if activePage.image's own dimensions ever end up
      // different from the cache's (e.g. a race during load, or the tiled
      // iPad placeholder's size settling after this cache was first built),
      // force a rebuild even though sessionsValid says it's fine — a stale-
      // sized cache is exactly what makes every session render shrunk into
      // the top-left corner instead of over the actual floor plan.
      const sizeStale = sessionsHL.width !== activePage.image.width || sessionsHL.height !== activePage.image.height
      if (sessionsValid && !sizeStale) {
        console.log('[Canvas] rebuildSessionsCache skipped - valid:', sessionsValid)
        return
      }
      if (sizeStale && sessionsValid) {
        console.warn('[Canvas] sessionsHL size stale vs activePage.image — forcing rebuild:',
          sessionsHL.width + 'x' + sessionsHL.height, 'vs', activePage.image.width + 'x' + activePage.image.height)
      }
      const img = activePage.image
      console.log('[Canvas] rebuilding sessions cache, count:', activePage.sessions.length, 'img:', img.width + 'x' + img.height)
      for (const c of [sessionsHL, sessionsPen, sessionsCount]) {
        c.width = img.width; c.height = img.height
      }
      const hlc  = sessionsHL.getContext('2d')
      const penc = sessionsPen.getContext('2d')
      if (!hlc || !penc) { console.warn('[Canvas] rebuildSessionsCache: no 2d context'); return }
      hlc.clearRect(0, 0, img.width, img.height)
      penc.clearRect(0, 0, img.width, img.height)
      activePage.sessions.forEach(s => {
        if (s._hidden || s._catHidden || !s.hlCanvas || s.hlCanvas.width === 0) return
        const mismatched = s.hlCanvas.width !== img.width || s.hlCanvas.height !== img.height
        if (mismatched) {
          console.warn('[Canvas] Session hlCanvas size mismatch vs page image:', s.id,
            s.hlCanvas.width + 'x' + s.hlCanvas.height, 'vs', img.width + 'x' + img.height, '— scaling to fit')
        }
        console.log('[Canvas] Drawing session to cache:', s.name, s.color, s.hlCanvas.width, 'x', s.hlCanvas.height)
        const tinted = tintCanvas(s.hlCanvas, s.color)
        // tintCanvas returning null means the color tint failed (invalid
        // dims, no 2d context) — draw the untinted source instead of
        // skipping the session outright, so the markup is at least visible
        // (in whatever color it was originally painted) rather than missing.
        const toDraw = tinted || s.hlCanvas
        if (!tinted) console.warn('[Canvas] tintCanvas returned null for session, drawing untinted:', s.id)
        // Draw scaled to the CURRENT page size rather than at native
        // resolution when they don't match — a session saved/decoded at a
        // different size (a stale cache, a since-changed calibration, a
        // race during load) would otherwise render shrunk into the
        // top-left corner instead of proportionally covering the same
        // area it was painted over.
        if (mismatched) hlc.drawImage(toDraw, 0, 0, img.width, img.height)
        else hlc.drawImage(toDraw, 0, 0)
      })
      activePage.sessions.forEach(s => {
        if (!s.penCanvas || s._hidden || s._catHidden) return
        if (s.penCanvas.width !== img.width || s.penCanvas.height !== img.height) {
          penc.drawImage(s.penCanvas, 0, 0, img.width, img.height)
        } else {
          penc.drawImage(s.penCanvas, 0, 0)
        }
      })
      sessionsValid = true
    }

    // history
    let dayRecords      = []
    let todayTarget       = 0
    let totalBuildingSF   = 0   // project's total_sf_target, for the header % bar
    let projectCost       = 0   // project's cost — fetched but not shown on this page for now (see ProjectDetail.jsx/Projects.jsx)
    let projectName        = ''
    let projectDescription = ''  // e.g. "Final Clean" — the scope's own name/description
    let jobName             = ''  // the scope's parent project (job) — the Sheet Report's real "Project name"
    let jobId               = null // resolved alongside jobName below — used by the Save Session plan-limit check
    let jobPlan             = null // this job's organization's plan — null (unlimited) until resolved
    let orgUnlimitedUntil   = null // this job's organization's unlimited_until — a Super Admin-granted plan-limit bypass, see src/lib/planLimits.js
    let lunchBreakMinutes   = 0   // per-crew-member deduction applied to man-hours in the Sheet Report (see Scope Settings)
    let orgLogoUrl          = null // company logo (Company Hub) — shown top-right on the Sheet Report
    let pageTags            = []   // tags attached to this page (Sheet Settings) — the category choices offered when saving/editing a session
    let activeCategoryFilter = new Set() // tag ids currently isolated on the canvas; empty = show every category
    let calYear         = 0
    let calMonth        = 0
    let calSelectedDate = null
    let dayColorIdx     = 0
    let editTarget      = null
    let editingSession  = false
    let prevTool        = 'rect'
    let draftInterval   = null
    let realtimeSub     = null
    let cachedLivePx    = 0   // pixel count of liveHlCanvas, updated on content change
    let cachedTotalPx   = 0   // pixel count of all sessions + live, updated on content change
    let cachedTodaySF   = 0   // unit total for today's sessions + live (used for daily progress bar) — despite the name, reads whichever field activePage.unitOfMeasure points at, not always sf
    let cachedTotalSF   = 0   // unit total for ALL sessions + live (used for header "Total" stat)
    let cachedLiveUnitVal = 0 // today's unsaved work in activePage.unitOfMeasure's own unit — SF from the live raster, LF from liveLFLines, count from liveCountMarkers

    // ── SCALE HELPERS ─────────────────────────────────────────────────────────
    function ppf(n, d) { return (96 * n) / d }

    // Shared with handleCalibClick's own save below — picking a scale from
    // the dropdown (or typing a custom one) used to only update activePage
    // in memory, with nothing written to the pages table at all. It LOOKED
    // saved (the select stayed on the picked value for the rest of the
    // session) but reopening the page — or another crew member opening it —
    // silently reverted to whatever scale was last actually calibrated,
    // with no indication anything had changed. Sessions logged in between
    // used whichever scale was active in memory at the time, so a sheet
    // could end up with some sessions' SF computed at one scale and others
    // at a different one, no warning either way.
    function saveScaleToDb({ ppf, scale, calibrated, ppi }) {
      console.log('[Canvas] Saving scale:', { pageId, ppf, scale, calibrated, ppi })
      supabase.from('pages').update({ pixels_per_foot: ppf, calibrated, scale, ppi }).eq('id', pageId)
        .then(({ error }) => {
          if (error) {
            // Older DBs won't have the ppi column yet (ALTER TABLE pages ADD
            // COLUMN ppi numeric;) — retry without it so the scale still saves.
            console.warn('[Canvas] Scale save with ppi failed, retrying without it:', error)
            supabase.from('pages').update({ pixels_per_foot: ppf, calibrated, scale }).eq('id', pageId)
              .then(({ error: err2 }) => console.log('[Canvas] Scale save (fallback) result:', err2 || 'success'))
          } else {
            console.log('[Canvas] Scale save result: success')
          }
        })
    }

    function onScaleChange() {
      if (!scaleSelectRef.current) return
      const v = scaleSelectRef.current.value
      if (customWrapRef.current) customWrapRef.current.style.display = v === 'custom' ? 'flex' : 'none'
      if (v === 'custom') { applyCustomScale(); return }
      if (activePage) {
        const s = SCALES[v]
        const ppi = activePage.ppi || 72 * 3.0
        activePage.ppf = (s.n / s.d) * ppi
        activePage.scale = v; activePage.calibrated = false
        if (calibInfoRef.current) calibInfoRef.current.style.display = 'none'
        saveScaleToDb({ ppf: activePage.ppf, scale: v, calibrated: false, ppi: activePage.ppi })
      }
      updateSFDisplay()
    }

    // Debounced (fires on every keystroke in the custom numerator/denominator
    // fields) — the local ppf/SF display still updates instantly, only the
    // DB write waits for a short pause so typing "36" doesn't fire two saves.
    let customScaleSaveTimer = null
    function applyCustomScale() {
      const n = parseFloat(cNumerRef.current?.value) || 1
      const d = parseFloat(cDenomRef.current?.value) || 30
      if (activePage) {
        const ppi = activePage.ppi || 72 * 3.0
        activePage.ppf = (n / d) * ppi
        activePage.scale = 'custom'; activePage.calibrated = false
        clearTimeout(customScaleSaveTimer)
        customScaleSaveTimer = setTimeout(() => {
          saveScaleToDb({ ppf: activePage.ppf, scale: 'custom', calibrated: false, ppi: activePage.ppi })
        }, 500)
      }
      updateSFDisplay()
    }

    // ── PAGE MANAGEMENT ───────────────────────────────────────────────────────
    // sourceUrl is the original floor_plan_url this page was rendered from —
    // kept around even for tiled pages (whose `image` is just a
    // {width,height} placeholder, not real pixels) so a sheet report can
    // re-render a snapshot base directly from the source file instead of
    // trying to read pixels back out of the OSD/WebGL tile viewer.
    function addPage(img, name, ppiIn, tileMeta = null, sourceUrl = null) {
      const sv = scaleSelectRef.current?.value || '1:8'
      const s  = SCALES[sv] || SCALES['1:8']
      const pg = {
        id: Date.now(), name, image: img,
        ppf: ppiIn ? (s.n / s.d) * ppiIn : ppf(s.n, s.d),
        scale: sv, ppi: ppiIn || null, tileMeta, sourceUrl,
        sessions: [], zoom: 1, pan: {x:0, y:0},
      }
      pages = [pg]; activePage = pg
      if (pageTitleRef.current) pageTitleRef.current.textContent = name
      applyScaleToPage(pg, ppiIn)
      ensureLive(); setupCanvases(); renderSessions(); updateSF()
    }

    function applyScaleToPage(pg, ppi) {
      const sv = pg.scale || '1:8'; if (sv === 'custom') return
      const s = SCALES[sv]; if (!s) return
      pg.ppf = ppi ? (s.n / s.d) * ppi : ppf(s.n, s.d)
    }

    // ── OPENSEADRAGON (tiled pages) ──────────────────────────────────────────
    // Phase 3: OSD is a renderer-only engine here — it draws tiles and owns
    // the viewport math, but never handles input itself (all its native
    // gestures are disabled below). drawEl stays the sole event target
    // exactly like a non-tiled page; onWheel/onDown/onMove/onTouchStart/
    // onTouchMove drive OSD's viewport via zoomAtScreenPoint/panByScreenDelta
    // instead of mutating activePage.pan/.zoom directly. activePage.zoom/pan
    // still get derived from OSD's viewport on every change (below), so
    // s2i(), calibration, and SF math need no changes at all.
    function teardownOsdViewer() {
      // Offline tile sources hand out blob: URLs (see buildOfflineTileSource
      // in offlineCache.js) that need explicit cleanup — the online tile
      // source (buildTileSource) has no .revoke, so this is a no-op there.
      currentOsdTileSource?.revoke?.()
      currentOsdTileSource = null
      if (osdViewer) { osdViewer.destroy(); osdViewer = null }
      // osdOverlayScale is only ever read from the update-viewport handler,
      // which only fires while osdViewer is set — no need to reset it here,
      // and doing so would race with init() setting it just before this runs
      // (called from setupOsdViewer, which runs after osdOverlayScale is set).
      osdContainerEl.style.display = 'none'
      planEl.style.display = 'block'
    }

    // Accepts an already-built OSD tile source object, not raw tile_meta —
    // the caller decides where tiles actually come from (buildTileSource()
    // for the network/online path, or an offline one backed by cached blob:
    // URLs — see initFromCache). Everything below (viewport tracking,
    // overlay scale math) is identical either way; OSD itself has no idea
    // whether a tile URL is a network request or a blob: URL, and manages
    // its own tile memory independently of the overlay canvases regardless
    // — that's what makes reusing it safe for offline mode without
    // reopening the memory-crash risk a flat, capped image was chosen to
    // avoid in the first place.
    function setupOsdViewer(tileSource) {
      teardownOsdViewer()
      currentOsdTileSource = tileSource
      planEl.style.display = 'none'
      osdContainerEl.style.display = 'block'

      osdViewer = OpenSeadragon({
        element: osdContainerEl,
        tileSources: tileSource,
        showNavigationControl: false,
        animationTime: 0,
        visibilityRatio: 1,
        // minZoomLevel/maxZoomLevel intentionally left at OSD's own defaults
        // (minZoomImageRatio 0.9 / maxZoomPixelRatio 1.1) rather than reusing
        // this app's MIN_ZOOM/MAX_ZOOM constants — those are calibrated in a
        // different unit (screen px per image px) than OSD's viewport-zoom
        // level, so plugging them in directly would clamp to the wrong range.
        gestureSettingsMouse: { dragToPan: false, pinchToZoom: false, scrollToZoom: false, clickToZoom: false },
        gestureSettingsTouch: { dragToPan: false, pinchToZoom: false, scrollToZoom: false, clickToZoom: false },
      })

      osdViewer.addHandler('update-viewport', () => {
        if (!activePage) return
        const tiledImage = osdViewer.world.getItemAt(0)
        if (!tiledImage) return
        // viewportToImageZoom is in tile_meta's full (uncapped) pixel space;
        // divide by osdOverlayScale to convert into the smaller space
        // activePage.image/liveHlCanvas/etc. actually use (see setupOsdViewer
        // caller in init()) — a capped-space pixel covers more physical area
        // than a full-res one, so it takes proportionally more screen px per
        // capped pixel to show the same true zoom level.
        const newZoom = tiledImage.viewportToImageZoom(osdViewer.viewport.getZoom(true)) / osdOverlayScale
        const newPan = tiledImage.imageToViewerElementCoordinates(new OpenSeadragon.Point(0, 0))
        // OSD fires this on any world/tile activity, not just real navigation
        // (e.g. tiles still loading in) — skip the (non-trivial) overlay
        // redraw when nothing actually moved, so drawing isn't competing with
        // spurious redraw work.
        if (newZoom === activePage.zoom && newPan.x === activePage.pan.x && newPan.y === activePage.pan.y) return
        activePage.zoom = newZoom
        activePage.pan = newPan
        scheduleRedraw()
      })
    }

    // ── CANVAS SETUP ──────────────────────────────────────────────────────────
    function ensureLive() {
      if (!activePage) return
      const img = activePage.image
      if (liveHlCanvas.width !== img.width || liveHlCanvas.height !== img.height) {
        liveHlCanvas.width = img.width; liveHlCanvas.height = img.height
        liveHlCtx = liveHlCanvas.getContext('2d')
      }
      if (livePenCanvas.width !== img.width || livePenCanvas.height !== img.height) {
        livePenCanvas.width = img.width; livePenCanvas.height = img.height
        livePenCtx = livePenCanvas.getContext('2d')
      }
    }

    function applyDPRTransform() {
      for (const ctx of [planCtx, hlCtx, penCtx, countCtx, drawCtx])
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0)
    }

    function setupCanvases() {
      cW = wrap.clientWidth; cH = wrap.clientHeight
      for (const c of [planEl, hlEl, penEl, countEl, drawEl]) {
        c.width = Math.round(cW * DPR); c.height = Math.round(cH * DPR)
        c.style.width = cW + 'px'; c.style.height = cH + 'px'
        c.style.display = 'block'
      }
      applyDPRTransform()
      if (uploadZoneRef.current) uploadZoneRef.current.classList.add('hidden')
      if (zoomBarRef.current) zoomBarRef.current.style.display = 'flex'
      ensureLive()
      if (!activePage._fitted) { resetView(); activePage._fitted = true }
      redrawAll()
    }

    function resetView() {
      if (!activePage) return
      const currentW = wrap.clientWidth
      const currentH = wrap.clientHeight
      cW = currentW
      cH = currentH
      // Tiled iPad pages: OpenSeadragon owns the actual rendered viewport, so
      // mutating activePage.zoom/.pan directly here (like the non-tiled path
      // below) only moves the overlay layers — markers, highlights — while
      // OSD's own rendering of the plan stays exactly where it was. Driving
      // OSD's own "fit to screen" instead keeps them in sync, the same way
      // zoomAtScreenPoint/panByScreenDelta already do for every other
      // navigation action.
      if (osdViewer) { osdViewer.viewport.goHome(true); return }
      const img = activePage.image
      const z = Math.min(currentW / img.width, currentH / img.height) * 0.95
      activePage.zoom = z
      activePage.pan = {
        x: (currentW - img.width * z) / 2,
        y: (currentH - img.height * z) / 2,
      }
      redrawAll()
    }

    // ── DRAW ─────────────────────────────────────────────────────────────────
    function redrawAll() {
      if (!activePage) return
      rebuildSessionsCache()

      // Tiled pages: OpenSeadragon owns drawing the base image itself, so
      // there's nothing to draw into planCtx and activePage.image is just a
      // {width,height} placeholder for the overlay coordinate math below.
      if (!activePage.tileMeta) {
        const img = activePage.image, z = activePage.zoom, p = activePage.pan
        planCtx.clearRect(0, 0, cW, cH)
        planCtx.save(); planCtx.translate(p.x, p.y); planCtx.scale(z, z)
        planCtx.imageSmoothingEnabled = true; planCtx.imageSmoothingQuality = 'high'
        planCtx.drawImage(img, 0, 0); planCtx.restore()
      }

      redrawHL(); redrawPen(); drawMarkersLayer()
      // An active (not-yet-baked) rectangle/polygon stays adjustable across
      // pan/zoom (mouse wheel, pinch, or the OSD viewport on tiled iPad
      // pages), so its preview needs to track the same transform as
      // everything else here. Passing lastMouseScreenPos (rather than
      // nothing) matters specifically for a poly/LF line with exactly one
      // point placed so far — drawActivePolyPreview/drawActiveLFPreview
      // both treat "one point, no live cursor position" as "nothing real
      // to show yet" and render blank, which used to only ever matter for
      // a static redraw (no mouse involved) but now also fires mid-drag
      // from edge auto-pan — without this, panning while only one point is
      // down would wipe the line from view instead of continuing it.
      if (activeRect) drawActiveRectPreview()
      if (activePoly) drawActivePolyPreview(lastMouseScreenPos)
      if (activeLFLine) drawActiveLFPreview(lastMouseScreenPos)
      if (creatingTextBox) drawActiveTextBoxPreview()
      // Keeps the live-editing <textarea> pinned to its box through zoom/pan
      // instead of only positioning it once at open time — see syncTextEditorPosition.
      if (textEditId != null) {
        const editing = liveTextLabels.find(t => t.id === textEditId)
        if (editing) syncTextEditorPosition(editing)
      }
    }

    function redrawHL() {
      if (!activePage) return
      hlCtx.clearRect(0, 0, cW, cH)
      const z = activePage.zoom, p = activePage.pan
      hlCtx.save(); hlCtx.translate(p.x, p.y); hlCtx.scale(z, z)
      hlCtx.globalAlpha = 0.30
      if (soloSession) {
        if (soloSession.hlCanvas) {
          const tinted = tintCanvas(soloSession.hlCanvas, soloSession.color)
          if (tinted) hlCtx.drawImage(tinted, 0, 0)
        }
      } else {
        if (sessionsHL.width > 0) hlCtx.drawImage(sessionsHL, 0, 0)
        if (liveHlCanvas.width > 0) hlCtx.drawImage(liveHlCanvas, 0, 0)
      }
      hlCtx.restore()
    }

    function redrawPen() {
      if (!activePage) return
      penCtx.clearRect(0, 0, cW, cH)
      const z = activePage.zoom, p = activePage.pan
      penCtx.save(); penCtx.translate(p.x, p.y); penCtx.scale(z, z)
      penCtx.globalAlpha = 1.0
      if (soloSession) {
        if (soloSession.penCanvas) penCtx.drawImage(soloSession.penCanvas, 0, 0)
      } else {
        if (sessionsPen.width > 0) penCtx.drawImage(sessionsPen, 0, 0)
        if (livePenCanvas.width > 0) penCtx.drawImage(livePenCanvas, 0, 0)
      }
      penCtx.restore()
    }

    // ── COUNT LAYER ───────────────────────────────────────────────────────────
    function drawMarkersLayer() {
      if (!activePage) return
      countCtx.clearRect(0, 0, cW, cH)
      const z = activePage.zoom, p = activePage.pan

      const all = []
      if (!soloSession) {
        activePage.sessions.forEach(s => {
          if (!s._hidden && !s._catHidden && s.countMarkers) s.countMarkers.forEach(m => all.push(m))
        })
        liveCountMarkers.forEach(m => all.push(m))
      } else if (soloSession.countMarkers) {
        soloSession.countMarkers.forEach(m => all.push(m))
      }

      all.forEach(m => {
        const sx = m.x * z + p.x
        const sy = m.y * z + p.y
        const r = Math.max(10, 14 * Math.min(z, 1.5))
        const isHovered = m.id === hoveredMarkerId

        countCtx.save()
        // Shadow for visibility
        countCtx.shadowColor = 'rgba(0,0,0,0.5)'
        countCtx.shadowBlur  = 4
        // Fill circle
        countCtx.beginPath()
        countCtx.arc(sx, sy, r, 0, Math.PI * 2)
        countCtx.fillStyle = isHovered ? '#ef4444' : (m.color || '#4ade80')
        countCtx.fill()
        countCtx.strokeStyle = '#fff'
        countCtx.lineWidth = 2
        countCtx.shadowBlur = 0
        countCtx.stroke()
        // Label
        countCtx.font = `bold ${Math.max(9, r * 0.85)}px system-ui,sans-serif`
        countCtx.textAlign = 'center'
        countCtx.textBaseline = 'middle'
        countCtx.fillStyle = '#fff'
        countCtx.fillText(isHovered ? '\u00d7' : String(m.num), sx, sy)
        countCtx.restore()
      })

      // Linear footage lines \u2014 committed (finished, baked) ones from saved
      // sessions plus this session's own liveLFLines. The in-progress
      // activeLFLine (still being placed/adjusted) is drawn separately by
      // drawActiveLFPreview() on drawCtx, same split as rect/poly.
      const allLines = []
      if (!soloSession) {
        activePage.sessions.forEach(s => {
          if (!s._hidden && !s._catHidden && s.lfLines) s.lfLines.forEach(l => allLines.push(l))
        })
        liveLFLines.forEach(l => allLines.push(l))
      } else if (soloSession.lfLines) {
        soloSession.lfLines.forEach(l => allLines.push(l))
      }
      allLines.forEach(l => {
        if (!l.points || l.points.length < 2) return
        const screenPts = l.points.map(pt => ({x: pt.x * z + p.x, y: pt.y * z + p.y}))
        countCtx.save()
        countCtx.strokeStyle = l.color || '#4ade80'
        countCtx.lineWidth = 3
        countCtx.lineCap = 'round'
        countCtx.lineJoin = 'round'
        countCtx.beginPath()
        countCtx.moveTo(screenPts[0].x, screenPts[0].y)
        for (let i = 1; i < screenPts.length; i++) countCtx.lineTo(screenPts[i].x, screenPts[i].y)
        countCtx.stroke()
        screenPts.forEach(sp => {
          countCtx.beginPath()
          countCtx.arc(sp.x, sp.y, 3, 0, Math.PI * 2)
          countCtx.fillStyle = l.color || '#4ade80'
          countCtx.fill()
        })
        const lf = toLF(lineLengthPx(l.points))
        const midIdx = Math.floor((screenPts.length - 1) / 2)
        const mid = screenPts.length % 2 === 1
          ? screenPts[Math.floor(screenPts.length / 2)]
          : {x: (screenPts[midIdx].x + screenPts[midIdx + 1].x) / 2, y: (screenPts[midIdx].y + screenPts[midIdx + 1].y) / 2}
        const label = Math.round(lf).toLocaleString() + ' LF'
        countCtx.font = 'bold 11px system-ui,sans-serif'
        const tw = countCtx.measureText(label).width
        countCtx.fillStyle = 'rgba(0,0,0,0.7)'
        countCtx.fillRect(mid.x - tw / 2 - 4, mid.y - 20, tw + 8, 16)
        countCtx.fillStyle = '#fff'
        countCtx.textAlign = 'center'
        countCtx.textBaseline = 'middle'
        countCtx.fillText(label, mid.x, mid.y - 12)
        countCtx.restore()
      })

      // Text labels — same split as everything else here: committed labels
      // from saved sessions plus this session's own liveTextLabels. Whichever
      // label textEditId points at is skipped since the live <textarea> is
      // sitting on top of it already.
      const allLabels = []
      if (!soloSession) {
        activePage.sessions.forEach(s => {
          if (!s._hidden && !s._catHidden && s.textLabels) s.textLabels.forEach(t => allLabels.push(t))
        })
        liveTextLabels.forEach(t => allLabels.push(t))
      } else if (soloSession.textLabels) {
        soloSession.textLabels.forEach(t => allLabels.push(t))
      }
      allLabels.forEach(t => {
        if (t.id === textEditId) return
        const sx = t.minX * z + p.x, sy = t.minY * z + p.y
        const boxW = (t.maxX - t.minX) * z, boxH = (t.maxY - t.minY) * z
        const fontPx = Math.max(8, (t.fontSize || 24) * z)
        countCtx.save()
        // Rotate the canvas around the box's own screen-space center, then
        // draw everything exactly as before at its plain (unrotated) screen
        // coordinates — simpler and more robust than rotating every point
        // this draw touches by hand, and it's exactly what hitTextBox/
        // hitTextBoxHandle's own un-rotate-the-pointer approach mirrors.
        if (t.rotation) {
          const scx = (t.minX + t.maxX) / 2 * z + p.x, scy = (t.minY + t.maxY) / 2 * z + p.y
          countCtx.translate(scx, scy)
          countCtx.rotate(t.rotation)
          countCtx.translate(-scx, -scy)
        }
        countCtx.font = `bold ${fontPx}px system-ui,sans-serif`
        countCtx.textAlign = 'left'
        countCtx.textBaseline = 'top'
        countCtx.fillStyle = t.color || '#000000'
        const lines = wrapTextLines(countCtx, t.text, Math.max(10, boxW))
        const lineH = fontPx * 1.2
        lines.forEach((line, i) => {
          if (i * lineH > boxH) return // clip to the box's height — the rest scrolled out in the editor too
          countCtx.fillText(line, sx, sy + i * lineH)
        })
        countCtx.restore()
      })

      // Corner resize handles — shown for ONE box at a time: whichever one
      // is actively being dragged/resized, or else whichever the pointer is
      // currently over. Drawing them on every committed box permanently
      // (the first cut of this) meant the box you'd just finished typing
      // into kept showing its dashed outline and handles forever afterward
      // — nothing ever visually confirmed it was done and committed, and it
      // looked like clicking away hadn't worked. Hover-only fixes that: move
      // off the box and its handles disappear, same as Rectangle only ever
      // showing handles on the one shape that's actually live.
      if (tool === 'text' && !soloSession) {
        const hoverId = textRotateBoxId || textResizeBoxId || textDragBoxId || hoveredTextBoxId
        const t = hoverId != null && hoverId !== textEditId ? liveTextLabels.find(x => x.id === hoverId) : null
        if (t) {
          const sx1 = t.minX * z + p.x, sy1 = t.minY * z + p.y
          const sx2 = t.maxX * z + p.x, sy2 = t.maxY * z + p.y
          countCtx.save()
          // Same rotate-the-canvas-around-center approach as the text draw
          // above — the dashed outline, corner handles, and the rotate
          // handle/stalk below all get drawn at their plain unrotated
          // coordinates and come out correctly rotated for free.
          if (t.rotation) {
            const scx = (t.minX + t.maxX) / 2 * z + p.x, scy = (t.minY + t.maxY) / 2 * z + p.y
            countCtx.translate(scx, scy)
            countCtx.rotate(t.rotation)
            countCtx.translate(-scx, -scy)
          }
          countCtx.strokeStyle = t.color || '#000000'
          countCtx.lineWidth = 1
          countCtx.setLineDash([4, 3])
          countCtx.strokeRect(sx1, sy1, sx2 - sx1, sy2 - sy1)
          countCtx.setLineDash([])
          const HR = 5
          ;[[sx1, sy1], [sx2, sy1], [sx1, sy2], [sx2, sy2]].forEach(([hx, hy]) => {
            countCtx.fillStyle = 'rgba(255,255,255,0.6)'
            countCtx.fillRect(hx - HR, hy - HR, HR * 2, HR * 2)
            countCtx.strokeStyle = t.color || '#000000'
            countCtx.lineWidth = 1.5
            countCtx.strokeRect(hx - HR, hy - HR, HR * 2, HR * 2)
          })
          // Rotate handle — a small circle above top-center on a short
          // stalk, same visual language as Bluebeam/PowerPoint's own rotate
          // handle. Its position here (top-center minus a fixed screen
          // offset) matches hitTextBoxHandle's 'rotate' corner exactly.
          const hcx = (sx1 + sx2) / 2, hcy = sy1 - ROTATE_HANDLE_OFFSET
          countCtx.beginPath()
          countCtx.moveTo(hcx, sy1)
          countCtx.lineTo(hcx, hcy + 6)
          countCtx.stroke()
          countCtx.beginPath()
          countCtx.arc(hcx, hcy, 6, 0, Math.PI * 2)
          countCtx.fillStyle = 'rgba(255,255,255,0.9)'
          countCtx.fill()
          countCtx.lineWidth = 1.5
          countCtx.strokeStyle = t.color || '#000000'
          countCtx.stroke()
          countCtx.restore()
        }
      }
    }

    function placeCountMarker(sx, sy) {
      if (!activePage) return
      const pt = s2i(sx, sy)
      liveCountMarkers.push({
        id: Date.now(),
        x: pt.x, y: pt.y,
        num: liveCountMarkers.length + 1,
        color: activeColor,
      })
      drawMarkersLayer()
      updateUnsaved(true)
    }

    // ── TEXT TOOL ────────────────────────────────────────────────────────────
    // Tracked as data (like count markers/LF lines), not rasterized, so it
    // stays editable and reads crisply at any zoom level instead of
    // becoming a fixed-resolution raster of whatever size it was typed at.
    // A box, not a bare point (like Rectangle) — drag out a size, then type
    // into it. Its screen rect is always recomputed from image-space bounds
    // * zoom, same as every other tool here, which is what keeps it glued to
    // the same spot and the same relative size while zooming instead of
    // drifting (a bare point + a fixed px fontSize, the old shape, didn't
    // have that guarantee for the live-editing <textarea> — this does).
    const TEXT_FONT_SIZE = 24          // image-space px, scales with zoom like everything else
    const TEXT_DEFAULT_W = 220         // screen px — used when a "drag" was really just a click
    const TEXT_DEFAULT_H = 60

    // Replaces the box with a NEW object at its shifted position rather
    // than mutating the existing one in place — liveTextLabels entries can
    // be captured by reference in an undo snapshot (txt: [...liveTextLabels]
    // is only a shallow copy), so mutating one in place would silently
    // rewrite history: undoing an unrelated paint stroke from before this
    // move would "restore" a snapshot whose text box had, by then, already
    // been dragged to its new spot right along with it.
    // dx/dy are the TOTAL offset from where the drag started (not a
    // per-frame delta) — orig is that starting box, captured once at
    // mousedown (textDragOrig), so every frame recomputes an absolute
    // position instead of compounding small deltas onto whatever the box
    // already was.
    function moveTextBox(id, orig, dx, dy) {
      liveTextLabels = liveTextLabels.map(t => t.id !== id ? t : {
        ...t, minX: orig.minX + dx, minY: orig.minY + dy, maxX: orig.maxX + dx, maxY: orig.maxY + dy,
      })
    }

    // Rotates a box to point its top edge at the current pointer position,
    // around the box's own center — the rotate handle sits straight above
    // center (angle -90°/-PI/2 from it) when rotation is 0, so adding PI/2
    // to the pointer's raw angle-from-center is what keeps the handle
    // tracking directly under the pointer as it's dragged, same feel as
    // Bluebeam/PowerPoint's own rotate handle. sx/sy are screen coords
    // (straight from the pointer event, same as hitTextBoxHandle uses) —
    // rotation is a pure angle, so screen vs. image space makes no
    // difference to it, only to where the center itself needs to be
    // measured from (zoom/pan), which this looks up fresh each call rather
    // than needing a snapshot the way resize/move's orig/fixed do.
    function rotateTextBox(id, sx, sy, snap) {
      if (!activePage) return
      const z = activePage.zoom, p = activePage.pan
      liveTextLabels = liveTextLabels.map(t => {
        if (t.id !== id) return t
        const scx = (t.minX + t.maxX) / 2 * z + p.x, scy = (t.minY + t.maxY) / 2 * z + p.y
        let rotation = Math.atan2(sy - scy, sx - scx) + Math.PI / 2
        // Shift-drag snaps to 15° increments — same idea as the LF tool's
        // own angle snap (snapToAngle), handy for squaring text up with a
        // sheet that's slightly off-axis or deliberately at a clean angle.
        if (snap) { const step = Math.PI / 12; rotation = Math.round(rotation / step) * step }
        return { ...t, rotation }
      })
    }

    // Removes a box whole — the only other way to get rid of one used to be
    // opening it and deleting all the text by hand, which is a strange
    // amount of typing just to throw something away. Bound to Delete/
    // Backspace while hovering a box (see the keydown handler) rather than
    // needing a click at all.
    function deleteTextBox(id) {
      liveTextLabels = liveTextLabels.filter(t => t.id !== id)
      if (hoveredTextBoxId === id) hoveredTextBoxId = null
      drawMarkersLayer()
      updateUnsaved(checkHasLiveContent())
    }

    const TEXT_MIN_FONT = 6
    const TEXT_MAX_FONT = 400

    // fixed is the corner OPPOSITE the one being dragged (stays put, like
    // Rectangle) and pt is where the dragged corner currently is — the new
    // bounds are just those two points' min/max, same as Rectangle's own
    // resize. Font size scales by the box's HEIGHT ratio (font size is a
    // vertical measure) rather than staying fixed, per the request that
    // dragging a corner should resize the text itself, not just re-wrap it
    // inside a differently-shaped box.
    function resizeTextBox(id, orig, fixed, pt) {
      // fixed is one of the box's own (already-local/unrotated) corners —
      // pt is a raw image-space point from the actual pointer though, so a
      // rotated box needs it mapped into that same local frame first before
      // comparing the two, same reasoning as hitTextBox/hitTextBoxHandle.
      const rotation = orig.rotation || 0
      const localPt = rotation
        ? unrotatePoint(pt.x, pt.y, (orig.minX + orig.maxX) / 2, (orig.minY + orig.maxY) / 2, rotation)
        : pt
      const minX = Math.min(fixed.x, localPt.x), maxX = Math.max(fixed.x, localPt.x)
      const minY = Math.min(fixed.y, localPt.y), maxY = Math.max(fixed.y, localPt.y)
      const origH = Math.max(1, orig.maxY - orig.minY)
      const ratio = (maxY - minY) / origH
      const ratioFont = Math.min(TEXT_MAX_FONT, Math.max(TEXT_MIN_FONT, (orig.fontSize || TEXT_FONT_SIZE) * ratio))
      // The height ratio alone can still overflow — a box that got narrower
      // wraps its text into MORE lines, so the same ratio-scaled font can
      // still be too tall for the new box. fitFontSizeToBox shrinks further
      // from that ratio target (never grows past it — this is a direct
      // manipulation, so it shouldn't override what the drag implies) until
      // the text actually fits.
      liveTextLabels = liveTextLabels.map(t => {
        if (t.id !== id) return t
        const fontSize = fitFontSizeToBox(t.text, maxX - minX, maxY - minY, ratioFont)
        return { ...t, minX, minY, maxX, maxY, fontSize }
      })
    }

    // How far above a text box's top edge the rotate handle sits, in screen
    // px — constant regardless of zoom, same reasoning as the corner
    // handles' own fixed hit radius below.
    const ROTATE_HANDLE_OFFSET = 28

    // Un-rotates a point by -rotation around (cx,cy) — pure 2D rotation
    // math, agnostic to whether the inputs are screen or image coordinates
    // (both hit-testing below and resizeTextBox's resize math use this with
    // different spaces). Maps a point from "however the box is actually
    // rotated right now" back into the box's own local frame, where minX/
    // minY/maxX/maxY — always axis-aligned by definition — can be tested/
    // computed against directly, exactly like an unrotated box already was.
    function unrotatePoint(sx, sy, cx, cy, rotation) {
      if (!rotation) return { x: sx, y: sy }
      const cos = Math.cos(-rotation), sin = Math.sin(-rotation)
      const dx = sx - cx, dy = sy - cy
      return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos }
    }

    // Walk in reverse so an overlapping later box wins the hit test,
    // matching the visual stacking order (later boxes draw on top).
    function hitTextBox(sx, sy) {
      if (!activePage) return null
      const z = activePage.zoom, p = activePage.pan
      for (let i = liveTextLabels.length - 1; i >= 0; i--) {
        const t = liveTextLabels[i]
        const scx = (t.minX + t.maxX) / 2 * z + p.x, scy = (t.minY + t.maxY) / 2 * z + p.y
        const local = unrotatePoint(sx, sy, scx, scy, t.rotation || 0)
        const sx1 = t.minX * z + p.x, sy1 = t.minY * z + p.y
        const sx2 = t.maxX * z + p.x, sy2 = t.maxY * z + p.y
        if (local.x >= sx1 - 4 && local.x <= sx2 + 4 && local.y >= sy1 - 4 && local.y <= sy2 + 4) return t
      }
      return null
    }

    // Corner-resize + rotate handles, checked across every existing box
    // (not just one "active" shape — Rectangle only ever has one live shape
    // at a time, but committed text boxes all sit there as data
    // simultaneously, so any of them needs to be grabbable). Walked in the
    // same reverse stacking order as hitTextBox for the same reason.
    //
    // The pointer is un-rotated into each box's own local frame before
    // testing — cheaper and far simpler than rotating every handle's
    // position out into screen space instead, and exactly mirrors how
    // drawMarkersLayer draws a rotated box's handles (rotate the CANVAS
    // around the box's center, then draw everything at its plain local
    // coordinates — see there).
    function hitTextBoxHandle(sx, sy, radius = 14) {
      if (!activePage) return null
      const z = activePage.zoom, p = activePage.pan
      for (let i = liveTextLabels.length - 1; i >= 0; i--) {
        const t = liveTextLabels[i]
        const scx = (t.minX + t.maxX) / 2 * z + p.x, scy = (t.minY + t.maxY) / 2 * z + p.y
        const local = unrotatePoint(sx, sy, scx, scy, t.rotation || 0)
        const corners = {
          nw: {x: t.minX, y: t.minY}, ne: {x: t.maxX, y: t.minY},
          sw: {x: t.minX, y: t.maxY}, se: {x: t.maxX, y: t.maxY},
          rotate: {x: (t.minX + t.maxX) / 2, y: t.minY - ROTATE_HANDLE_OFFSET / z},
        }
        for (const name in corners) {
          const hx = corners[name].x * z + p.x, hy = corners[name].y * z + p.y
          if (Math.hypot(local.x - hx, local.y - hy) < radius) return {box: t, handle: name}
        }
      }
      return null
    }

    function textResizeAnchor(box, handle) {
      if (handle === 'nw') return {x: box.maxX, y: box.maxY}
      if (handle === 'ne') return {x: box.minX, y: box.maxY}
      if (handle === 'sw') return {x: box.maxX, y: box.minY}
      return {x: box.minX, y: box.minY}  // 'se'
    }

    // Splits on explicit newlines first, then word-wraps each paragraph to
    // fit maxWidth (screen px, matching whatever font ctx is currently set
    // to) — used both to render committed boxes and to hit-test/size them.
    function wrapTextLines(ctx, text, maxWidth) {
      const out = []
      String(text).split('\n').forEach(para => {
        const words = para.split(' ')
        let line = ''
        words.forEach(word => {
          const test = line ? line + ' ' + word : word
          if (line && ctx.measureText(test).width > maxWidth) { out.push(line); line = word }
          else line = test
        })
        out.push(line)
      })
      return out
    }

    // Shrinks fontSize (image-space px, same units the box's own fontSize
    // field is stored in) until the wrapped text's total line height fits
    // inside boxH at the box's current width — measured with the real
    // wrap/measure path (wrapTextLines + countCtx), not a size-ratio guess,
    // so this actually matches what drawMarkersLayer will render. Never
    // grows past startFont — callers pass the size they'd prefer (the
    // default, or a ratio-scaled target from an explicit resize) and this
    // only pulls it down as far as needed to stop the text overflowing.
    function fitFontSizeToBox(text, boxW, boxH, startFont) {
      let fontSize = Math.min(TEXT_MAX_FONT, Math.max(TEXT_MIN_FONT, startFont))
      if (!text) return fontSize
      while (fontSize > TEXT_MIN_FONT) {
        countCtx.font = `bold ${fontSize}px system-ui,sans-serif`
        const lines = wrapTextLines(countCtx, text, Math.max(10, boxW))
        if (lines.length * fontSize * 1.2 <= boxH) break
        fontSize -= 1
      }
      return fontSize
    }

    function drawActiveTextBoxPreview() {
      drawCtx.clearRect(0, 0, cW, cH)
      if (!creatingTextBox || !activePage) return
      const z = activePage.zoom, p = activePage.pan
      const sx1 = creatingTextBox.minX * z + p.x, sy1 = creatingTextBox.minY * z + p.y
      const sx2 = creatingTextBox.maxX * z + p.x, sy2 = creatingTextBox.maxY * z + p.y
      drawCtx.save()
      drawCtx.strokeStyle = activeColor
      drawCtx.lineWidth = 2
      drawCtx.setLineDash([6, 4])
      drawCtx.strokeRect(sx1, sy1, sx2 - sx1, sy2 - sy1)
      drawCtx.restore()
    }

    // Keeps the live-editing <textarea> glued to its box's current screen
    // rect — called from redrawAll() too (not just when the box is first
    // opened), so it tracks zoom/pan instead of going stale mid-edit.
    function syncTextEditorPosition(box) {
      const input = textInputRef.current
      if (!input || !activePage || !box) return
      const z = activePage.zoom, p = activePage.pan
      const sx1 = box.minX * z + p.x, sy1 = box.minY * z + p.y
      const sx2 = box.maxX * z + p.x, sy2 = box.maxY * z + p.y
      input.style.left   = sx1 + 'px'
      input.style.top    = sy1 + 'px'
      input.style.width  = Math.max(40, sx2 - sx1) + 'px'
      input.style.height = Math.max(24, sy2 - sy1) + 'px'
      input.style.fontSize = Math.max(8, (box.fontSize || TEXT_FONT_SIZE) * z) + 'px'
      // Re-opening an already-rotated box to edit its text — CSS rotates
      // around the element's own center by default, which matches the
      // canvas-side rotation's pivot (the box's center) exactly.
      input.style.transform = box.rotation ? `rotate(${box.rotation}rad)` : 'none'
    }

    // On mouseup/touchend after dragging out a new box — a drag too small to
    // register as deliberate sizing (i.e. this was really just a click)
    // gets a sensible default size anchored at the click point instead of a
    // sliver nobody could type into.
    function finalizeTextBoxCreation() {
      const box = creatingTextBox
      creatingTextBox = null; textCreateFixed = null
      drawCtx.clearRect(0, 0, cW, cH)
      if (!box || !activePage) return
      const z = activePage.zoom
      let {minX, minY, maxX, maxY} = box
      if ((maxX - minX) * z < 24 && (maxY - minY) * z < 24) {
        maxX = minX + TEXT_DEFAULT_W / z
        maxY = minY + TEXT_DEFAULT_H / z
      }
      const entry = { id: Date.now(), minX, minY, maxX, maxY, text: '', color: activeColor, fontSize: TEXT_FONT_SIZE }
      liveTextLabels.push(entry)
      openTextEditor(entry, true)
    }

    // isNew: true for a box just created (empty text) — Escape on it
    // discards the box entirely rather than "reverting" to blank.
    function openTextEditor(entry, isNew = false) {
      if (!activePage) return
      if (soloSession) { soloSession = null; renderSessions() }
      const input = textInputRef.current
      if (!input) return
      textEditId = entry.id
      textEditOrigText = isNew ? null : entry.text
      input.value = entry.text || ''
      input.style.color = entry.color || '#000000'
      syncTextEditorPosition(entry)
      input.style.display = 'block'
      drawMarkersLayer() // hide the box being edited (see textEditId check there)
      input.focus()
      if (!isNew) input.select()
    }

    function commitTextLabel() {
      const input = textInputRef.current
      if (!input || input.style.display === 'none') return
      const text = input.value.trim()
      const editId = textEditId
      input.style.display = 'none'; input.blur()
      textEditId = null; textEditOrigText = null
      if (editId) {
        // Replaces (rather than mutates) the array element for the same
        // reason moveTextBox does — see its comment.
        if (!text) liveTextLabels = liveTextLabels.filter(t => t.id !== editId)
        else liveTextLabels = liveTextLabels.map(t => {
          if (t.id !== editId) return t
          // Auto-fit on every commit, not just on an explicit resize drag —
          // this is what actually fixes "box smaller than the text just
          // stays bigger": a box's font can grow back toward the default
          // once shorter text fits again, or shrink further if what was
          // just typed no longer fits at its current size.
          const startFont = Math.max(t.fontSize || TEXT_FONT_SIZE, TEXT_FONT_SIZE)
          const fontSize = fitFontSizeToBox(text, t.maxX - t.minX, t.maxY - t.minY, startFont)
          return { ...t, text, fontSize }
        })
      }
      drawMarkersLayer(); updateUnsaved(checkHasLiveContent())
    }

    function cancelTextLabel() {
      const input = textInputRef.current
      const editId = textEditId
      const origText = textEditOrigText
      if (input) { input.style.display = 'none'; input.blur() }
      if (editId) {
        if (origText == null) liveTextLabels = liveTextLabels.filter(t => t.id !== editId)
        else liveTextLabels = liveTextLabels.map(t => t.id === editId ? {...t, text: origText} : t)
      }
      textEditId = null; textEditOrigText = null
      drawMarkersLayer()
    }

    // ── RECTANGLE TOOL ────────────────────────────────────────────────────────
    function hitRectHandle(sx, sy) {
      if (!activeRect || !activePage) return null
      const z = activePage.zoom, p = activePage.pan
      const corners = {
        nw: {x: activeRect.minX, y: activeRect.minY},
        ne: {x: activeRect.maxX, y: activeRect.minY},
        sw: {x: activeRect.minX, y: activeRect.maxY},
        se: {x: activeRect.maxX, y: activeRect.maxY},
      }
      for (const name in corners) {
        const hx = corners[name].x * z + p.x, hy = corners[name].y * z + p.y
        if (Math.hypot(sx - hx, sy - hy) < 16) return name
      }
      return null
    }

    // The image-space point that stays fixed while dragging a given corner
    // handle — the OPPOSITE corner of activeRect's CURRENT bounds. Must be
    // recomputed every time a handle is grabbed (not just once at rect
    // creation), or resizing after the rect has already been moved/resized
    // once snaps it back to a stale anchor from an earlier drag.
    function rectAnchorForHandle(handle) {
      if (handle === 'nw') return {x: activeRect.maxX, y: activeRect.maxY}
      if (handle === 'ne') return {x: activeRect.minX, y: activeRect.maxY}
      if (handle === 'sw') return {x: activeRect.maxX, y: activeRect.minY}
      return {x: activeRect.minX, y: activeRect.minY}  // 'se'
    }

    function drawActiveRectPreview() {
      drawCtx.clearRect(0, 0, cW, cH)
      if (!activeRect || !activePage) return
      // A fresh tap-without-drag creates a zero-size rect that stays around
      // until it's dragged or discarded — don't show its outline/handles/SF
      // label until it's actually been dragged to a real size, or it just
      // sits there as a stray "0 SF" square (including reappearing on every
      // zoom/pan redraw).
      if (activeRect.maxX - activeRect.minX < 2 && activeRect.maxY - activeRect.minY < 2) return
      const z = activePage.zoom, p = activePage.pan
      const sx1 = activeRect.minX * z + p.x, sy1 = activeRect.minY * z + p.y
      const sx2 = activeRect.maxX * z + p.x, sy2 = activeRect.maxY * z + p.y
      drawCtx.save()
      drawCtx.fillStyle = activeColor
      drawCtx.globalAlpha = 0.30
      drawCtx.fillRect(sx1, sy1, sx2 - sx1, sy2 - sy1)
      drawCtx.globalAlpha = 1
      drawCtx.strokeStyle = activeColor
      drawCtx.lineWidth = 2
      drawCtx.setLineDash([6, 4])
      drawCtx.strokeRect(sx1, sy1, sx2 - sx1, sy2 - sy1)
      drawCtx.setLineDash([])
      const HR = 6
      ;[[sx1, sy1], [sx2, sy1], [sx1, sy2], [sx2, sy2]].forEach(([hx, hy]) => {
        // Semi-transparent fill so the floor plan underneath stays visible
        // while lining up a corner precisely — a solid square hides exactly
        // the spot you're trying to place it against.
        drawCtx.fillStyle = 'rgba(255,255,255,0.5)'
        drawCtx.fillRect(hx - HR, hy - HR, HR * 2, HR * 2)
        drawCtx.strokeStyle = activeColor
        drawCtx.lineWidth = 2
        drawCtx.strokeRect(hx - HR, hy - HR, HR * 2, HR * 2)
      })
      drawCtx.restore()

      const rectSF = Math.round(toSF((activeRect.maxX - activeRect.minX) * (activeRect.maxY - activeRect.minY)))
      const label = rectSF.toLocaleString() + ' SF'
      drawCtx.save()
      drawCtx.font = 'bold 12px system-ui,sans-serif'
      const tw = drawCtx.measureText(label).width
      const lx = Math.min(sx1, sx2), ly = Math.min(sy1, sy2) - 10
      drawCtx.fillStyle = 'rgba(0,0,0,0.75)'
      drawCtx.fillRect(lx - 4, ly - 14, tw + 8, 18)
      drawCtx.fillStyle = '#fff'
      drawCtx.fillText(label, lx, ly)
      drawCtx.restore()
    }

    // Keeps every markup independent — erases whatever part of the CURRENT
    // live work (liveHlCanvas) falls on top of area already highlighted by
    // OTHER, already-saved sessions on this page (sessionsHL), so the same
    // physical square footage never gets counted toward more than one
    // session's SF. sessionsHL never includes a session currently being
    // "Paint More"-edited (it's hidden from the cache for the duration —
    // see startPaintEdit), so re-touching that session's own existing area
    // is unaffected; only overlap with everyone else's work is clipped.
    function clipLiveHLAgainstSessions() {
      rebuildSessionsCache()
      if (!sessionsHL.width || !liveHlCanvas.width) return
      liveHlCtx.save()
      liveHlCtx.globalCompositeOperation = 'destination-out'
      liveHlCtx.drawImage(sessionsHL, 0, 0)
      liveHlCtx.restore()
    }

    // Rasterizes the active rectangle into liveHlCanvas (same layer/undo/SF
    // semantics as a freehand highlight stroke) and clears the adjustable
    // shape state. Degenerate (near-zero-area) rects are discarded silently
    // — a plain tap with no drag shouldn't leave a stray sliver.
    function bakeActiveRect() {
      if (!activeRect) return
      const w = activeRect.maxX - activeRect.minX
      const h = activeRect.maxY - activeRect.minY
      if (w < 2 || h < 2) { activeRect = null; rectHandle = null; drawActiveRectPreview(); return }
      undoStack.push({
        hl:  liveHlCtx.getImageData(0, 0, liveHlCanvas.width, liveHlCanvas.height),
        pen: livePenCtx.getImageData(0, 0, livePenCanvas.width, livePenCanvas.height),
        cnt: [...liveCountMarkers],
        lf:  snapshotLFLines(),
        txt: [...liveTextLabels],
      })
      if (undoStack.length > MAX_UNDO) undoStack.shift()
      liveHlCtx.save()
      liveHlCtx.globalCompositeOperation = 'source-over'
      liveHlCtx.fillStyle = activeColor
      liveHlCtx.fillRect(activeRect.minX, activeRect.minY, w, h)
      liveHlCtx.restore()
      clipLiveHLAgainstSessions()
      activeRect = null; rectHandle = null
      drawActiveRectPreview()
      redrawAll(); updateSF()
      if (checkHasLiveContent()) updateUnsaved(true)
    }

    // ── POLYGON TOOL ──────────────────────────────────────────────────────────
    function polygonAreaPx(points) {
      let area = 0
      for (let i = 0; i < points.length; i++) {
        const j = (i + 1) % points.length
        area += points[i].x * points[j].y - points[j].x * points[i].y
      }
      return Math.abs(area) / 2
    }

    function pointInPolygon(pt, points) {
      let inside = false
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const xi = points[i].x, yi = points[i].y
        const xj = points[j].x, yj = points[j].y
        const intersect = ((yi > pt.y) !== (yj > pt.y)) &&
          (pt.x < (xj - xi) * (pt.y - yi) / (yj - yi) + xi)
        if (intersect) inside = !inside
      }
      return inside
    }

    function hitPolyVertex(sx, sy) {
      if (!activePoly || !activePage) return null
      const z = activePage.zoom, p = activePage.pan
      for (let i = 0; i < activePoly.points.length; i++) {
        const hx = activePoly.points[i].x * z + p.x, hy = activePoly.points[i].y * z + p.y
        if (Math.hypot(sx - hx, sy - hy) < 16) return i
      }
      return null
    }

    function drawActivePolyPreview(cursorPos) {
      drawCtx.clearRect(0, 0, cW, cH)
      if (!activePoly || !activePage || activePoly.points.length === 0) return
      // A single placed point with no live rubber-band line (a static
      // redraw during zoom/pan, not an active mouse-move) has nothing real
      // to show yet — same "don't render a stray marker with zero real
      // content" fix already applied to the rectangle tool. Once there's a
      // second point (a real line exists) or a live cursor position to
      // preview toward, it always renders.
      if (activePoly.points.length === 1 && !activePoly.closed && !cursorPos) return
      const z = activePage.zoom, p = activePage.pan
      const screenPts = activePoly.points.map(pt => ({x: pt.x * z + p.x, y: pt.y * z + p.y}))

      drawCtx.save()
      drawCtx.beginPath()
      drawCtx.moveTo(screenPts[0].x, screenPts[0].y)
      for (let i = 1; i < screenPts.length; i++) drawCtx.lineTo(screenPts[i].x, screenPts[i].y)
      if (activePoly.closed) {
        drawCtx.closePath()
        drawCtx.fillStyle = activeColor
        drawCtx.globalAlpha = 0.30
        drawCtx.fill()
        drawCtx.globalAlpha = 1
      } else if (cursorPos) {
        // Rubber-band preview of the segment that would be added next.
        drawCtx.lineTo(cursorPos.x, cursorPos.y)
      }
      drawCtx.strokeStyle = activeColor
      drawCtx.lineWidth = 2
      drawCtx.setLineDash(activePoly.closed ? [] : [6, 4])
      drawCtx.stroke()
      drawCtx.setLineDash([])
      drawCtx.restore()

      const HR = 6
      screenPts.forEach((sp, i) => {
        // The first vertex is drawn larger while still placing points — it's
        // the "click here to close" target once there are enough points.
        const isCloseTarget = !activePoly.closed && i === 0 && activePoly.points.length >= 3
        const r = isCloseTarget ? HR + 2 : HR
        // Semi-transparent so the floor plan shows through while placing a
        // vertex precisely, instead of a solid square hiding the spot.
        drawCtx.fillStyle = 'rgba(255,255,255,0.5)'
        drawCtx.fillRect(sp.x - r, sp.y - r, r * 2, r * 2)
        drawCtx.strokeStyle = activeColor
        drawCtx.lineWidth = 2
        drawCtx.strokeRect(sp.x - r, sp.y - r, r * 2, r * 2)
      })

      if (activePoly.closed && activePoly.points.length >= 3) {
        const polySF = Math.round(toSF(polygonAreaPx(activePoly.points)))
        const label = polySF.toLocaleString() + ' SF'
        const minX = Math.min(...screenPts.map(sp => sp.x))
        const minY = Math.min(...screenPts.map(sp => sp.y))
        drawCtx.save()
        drawCtx.font = 'bold 12px system-ui,sans-serif'
        const tw = drawCtx.measureText(label).width
        drawCtx.fillStyle = 'rgba(0,0,0,0.75)'
        drawCtx.fillRect(minX - 4, minY - 24, tw + 8, 18)
        drawCtx.fillStyle = '#fff'
        drawCtx.fillText(label, minX, minY - 10)
        drawCtx.restore()
      }
    }

    // Rasterizes the closed polygon into liveHlCanvas — same layer/undo/SF/
    // clip semantics as bakeActiveRect. Discards silently if it never made
    // it to a valid, closed 3+-point shape.
    function bakePolygon() {
      if (!activePoly) return
      if (!activePoly.closed || activePoly.points.length < 3) {
        activePoly = null; polyDragMode = null; polyVertexIdx = null
        drawActivePolyPreview(); return
      }
      undoStack.push({
        hl:  liveHlCtx.getImageData(0, 0, liveHlCanvas.width, liveHlCanvas.height),
        pen: livePenCtx.getImageData(0, 0, livePenCanvas.width, livePenCanvas.height),
        cnt: [...liveCountMarkers],
        lf:  snapshotLFLines(),
        txt: [...liveTextLabels],
      })
      if (undoStack.length > MAX_UNDO) undoStack.shift()
      liveHlCtx.save()
      liveHlCtx.globalCompositeOperation = 'source-over'
      liveHlCtx.fillStyle = activeColor
      liveHlCtx.beginPath()
      liveHlCtx.moveTo(activePoly.points[0].x, activePoly.points[0].y)
      for (let i = 1; i < activePoly.points.length; i++) liveHlCtx.lineTo(activePoly.points[i].x, activePoly.points[i].y)
      liveHlCtx.closePath()
      liveHlCtx.fill()
      liveHlCtx.restore()
      clipLiveHLAgainstSessions()
      activePoly = null; polyDragMode = null; polyVertexIdx = null
      drawActivePolyPreview()
      redrawAll(); updateSF()
      if (checkHasLiveContent()) updateUnsaved(true)
    }

    // ── LINEAR FOOTAGE TOOL ───────────────────────────────────────────────────
    function lineLengthPx(points) {
      let len = 0
      for (let i = 1; i < points.length; i++) len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
      return len
    }
    function toLF(px) { return activePage ? px / activePage.ppf : 0 }
    function snapshotLFLines() { return liveLFLines.map(l => ({ ...l, points: l.points.map(p => ({ ...p })) })) }

    function hitLFVertex(sx, sy) {
      if (!activeLFLine || !activePage) return null
      const z = activePage.zoom, p = activePage.pan
      for (let i = 0; i < activeLFLine.points.length; i++) {
        const hx = activeLFLine.points[i].x * z + p.x, hy = activeLFLine.points[i].y * z + p.y
        if (Math.hypot(sx - hx, sy - hy) < 16) return i
      }
      return null
    }

    // Screen-space distance from a point to the nearest point on a segment —
    // used to grab-and-move a finished line by clicking anywhere along it,
    // not just on an endpoint handle.
    function distToSegment(pt, a, b) {
      const dx = b.x - a.x, dy = b.y - a.y
      const lenSq = dx * dx + dy * dy
      if (lenSq === 0) return Math.hypot(pt.x - a.x, pt.y - a.y)
      let t = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq
      t = Math.max(0, Math.min(1, t))
      return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy))
    }
    function hitLFLineBody(sx, sy) {
      if (!activeLFLine || !activePage) return false
      const z = activePage.zoom, p = activePage.pan
      for (let i = 1; i < activeLFLine.points.length; i++) {
        const a = {x: activeLFLine.points[i - 1].x * z + p.x, y: activeLFLine.points[i - 1].y * z + p.y}
        const b = {x: activeLFLine.points[i].x * z + p.x, y: activeLFLine.points[i].y * z + p.y}
        if (distToSegment({x: sx, y: sy}, a, b) < 12) return true
      }
      return false
    }

    // Click-to-reselect an already-committed LF line — pulls it back into
    // activeLFLine (already finished, so vertex-drag/move work immediately)
    // for editing, removing it from liveLFLines until it's recommitted.
    // Mirrors hitTextBox's click-to-reopen for committed text boxes, a
    // capability LF never had before (rect/poly can't have this — they're
    // rasterized on commit, with no vector data left to reselect).
    function hitCommittedLFLine(sx, sy) {
      if (!activePage) return -1
      const z = activePage.zoom, p = activePage.pan
      for (let li = liveLFLines.length - 1; li >= 0; li--) {
        const pts = liveLFLines[li].points
        for (let i = 1; i < pts.length; i++) {
          const a = {x: pts[i - 1].x * z + p.x, y: pts[i - 1].y * z + p.y}
          const b = {x: pts[i].x * z + p.x, y: pts[i].y * z + p.y}
          if (distToSegment({x: sx, y: sy}, a, b) < 12) return li
        }
      }
      return -1
    }

    function drawActiveLFPreview(cursorPos) {
      drawCtx.clearRect(0, 0, cW, cH)
      if (!activeLFLine || !activePage || activeLFLine.points.length === 0) return
      // Same "nothing real to show yet" guard as the rectangle/polygon tools.
      if (activeLFLine.points.length === 1 && !activeLFLine.finished && !cursorPos) return
      const z = activePage.zoom, p = activePage.pan
      const cursorImgPt = (!activeLFLine.finished && cursorPos) ? s2i(cursorPos.x, cursorPos.y) : null
      const effectivePoints = cursorImgPt ? [...activeLFLine.points, cursorImgPt] : activeLFLine.points
      const screenPts = effectivePoints.map(pt => ({x: pt.x * z + p.x, y: pt.y * z + p.y}))

      drawCtx.save()
      drawCtx.beginPath()
      drawCtx.moveTo(screenPts[0].x, screenPts[0].y)
      for (let i = 1; i < screenPts.length; i++) drawCtx.lineTo(screenPts[i].x, screenPts[i].y)
      drawCtx.strokeStyle = activeColor
      drawCtx.lineWidth = 3
      drawCtx.setLineDash(activeLFLine.finished ? [] : [6, 4])
      drawCtx.stroke()
      drawCtx.setLineDash([])
      drawCtx.restore()

      const HR = 6
      const realScreenPts = activeLFLine.points.map(pt => ({x: pt.x * z + p.x, y: pt.y * z + p.y}))
      realScreenPts.forEach((sp, i) => {
        // The last vertex is drawn larger while still placing points — it's
        // the "click here to finish" target once there's a real segment.
        const isFinishTarget = !activeLFLine.finished && i === realScreenPts.length - 1 && activeLFLine.points.length >= 2
        const r = isFinishTarget ? HR + 2 : HR
        // Semi-transparent so the floor plan shows through while placing a
        // point precisely, instead of a solid square hiding the spot.
        drawCtx.fillStyle = 'rgba(255,255,255,0.5)'
        drawCtx.fillRect(sp.x - r, sp.y - r, r * 2, r * 2)
        drawCtx.strokeStyle = activeColor
        drawCtx.lineWidth = 2
        drawCtx.strokeRect(sp.x - r, sp.y - r, r * 2, r * 2)
      })

      if (effectivePoints.length >= 2) {
        const lf = Math.round(toLF(lineLengthPx(effectivePoints)))
        const label = lf.toLocaleString() + ' LF'
        const minX = Math.min(...screenPts.map(sp => sp.x))
        const minY = Math.min(...screenPts.map(sp => sp.y))
        drawCtx.save()
        drawCtx.font = 'bold 12px system-ui,sans-serif'
        const tw = drawCtx.measureText(label).width
        drawCtx.fillStyle = 'rgba(0,0,0,0.75)'
        drawCtx.fillRect(minX - 4, minY - 24, tw + 8, 18)
        drawCtx.fillStyle = '#fff'
        drawCtx.fillText(label, minX, minY - 10)
        drawCtx.restore()
      }
    }

    // Commits the finished line into liveLFLines — tracked as exact
    // geometry (like count markers), not rasterized into any highlight
    // canvas, since LF is a length (segment distances / ppf), not an area.
    // Discards silently if it never made it to a valid, finished 2+-point line.
    function commitLFLine() {
      if (!activeLFLine) return
      if (!activeLFLine.finished || activeLFLine.points.length < 2) {
        activeLFLine = null; lfDragMode = null; lfVertexIdx = null
        drawActiveLFPreview(); return
      }
      liveLFLines.push({id: Date.now(), points: activeLFLine.points, color: activeColor})
      activeLFLine = null; lfDragMode = null; lfVertexIdx = null
      drawActiveLFPreview()
      drawMarkersLayer()
      updateUnsaved(true)
    }

    // ── COPY / PASTE (Ctrl/Cmd+C / Ctrl/Cmd+V) ─────────────────────────────────
    // Rect/poly/lf all store clipboard geometry relative to the shape's own
    // top-left, so pasting is just "rebuild at a new anchor point" — the
    // anchor (lastX/lastY) advances by PASTE_OFFSET on every paste and gets
    // reset on every copy, so repeated Ctrl+V without an intervening Ctrl+C
    // cascades diagonally from the last paste rather than stacking exactly
    // on top of itself.
    function copyActiveShape() {
      if (tool === 'rect' && activeRect) {
        shapeClipboard = {
          tool: 'rect',
          w: activeRect.maxX - activeRect.minX,
          h: activeRect.maxY - activeRect.minY,
          lastX: activeRect.minX, lastY: activeRect.minY,
        }
      } else if (tool === 'poly' && activePoly && activePoly.closed) {
        const minX = Math.min(...activePoly.points.map(p => p.x))
        const minY = Math.min(...activePoly.points.map(p => p.y))
        shapeClipboard = {
          tool: 'poly',
          relPoints: activePoly.points.map(p => ({ x: p.x - minX, y: p.y - minY })),
          lastX: minX, lastY: minY,
        }
      } else if (tool === 'lf' && activeLFLine && activeLFLine.finished) {
        const minX = Math.min(...activeLFLine.points.map(p => p.x))
        const minY = Math.min(...activeLFLine.points.map(p => p.y))
        shapeClipboard = {
          tool: 'lf',
          relPoints: activeLFLine.points.map(p => ({ x: p.x - minX, y: p.y - minY })),
          lastX: minX, lastY: minY, color: activeColor,
        }
      } else if (tool === 'text' && hoveredTextBoxId != null) {
        // Keyed off hoveredTextBoxId (mouse hovering a committed box), not
        // textEditId — the window keydown handler this feeds is skipped
        // entirely while the textarea itself is focused (isTyping, above),
        // on purpose: Ctrl+C while actually typing needs to stay the
        // browser's own native copy-the-selected-text behavior, not get
        // hijacked into copying the whole box. Same trigger Delete/Backspace
        // already uses for a committed text box.
        const entry = liveTextLabels.find(t => t.id === hoveredTextBoxId)
        if (!entry) return
        shapeClipboard = {
          tool: 'text',
          w: entry.maxX - entry.minX, h: entry.maxY - entry.minY,
          text: entry.text, color: entry.color, fontSize: entry.fontSize, rotation: entry.rotation || 0,
          lastX: entry.minX, lastY: entry.minY,
        }
      }
    }

    function pasteShape() {
      if (!shapeClipboard || shapeClipboard.tool !== tool || !activePage) return
      const c = shapeClipboard
      const newX = c.lastX + PASTE_OFFSET, newY = c.lastY + PASTE_OFFSET
      c.lastX = newX; c.lastY = newY

      if (tool === 'rect') {
        bakeActiveRect()
        activeRect = { minX: newX, minY: newY, maxX: newX + c.w, maxY: newY + c.h }
        rectHandle = null
        drawActiveRectPreview(); updateSFDisplay(); updateUnsaved(true)
      } else if (tool === 'poly') {
        bakePolygon()
        activePoly = { points: c.relPoints.map(p => ({ x: p.x + newX, y: p.y + newY })), closed: true }
        polyDragMode = null; polyVertexIdx = null
        drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(true)
      } else if (tool === 'lf') {
        commitLFLine()
        activeLFLine = { points: c.relPoints.map(p => ({ x: p.x + newX, y: p.y + newY })), finished: true }
        lfDragMode = null; lfVertexIdx = null
        pickColor(c.color)
        drawActiveLFPreview(); updateUnsaved(true)
      } else if (tool === 'text') {
        commitTextLabel()
        const entry = { id: Date.now(), minX: newX, minY: newY, maxX: newX + c.w, maxY: newY + c.h, text: c.text, color: c.color, fontSize: c.fontSize, rotation: c.rotation || 0 }
        liveTextLabels.push(entry)
        drawMarkersLayer(); updateUnsaved(true)
      }
    }

    function tintCanvas(src, hexColor) {
      try {
        if (!src || !hexColor || src.width === 0 || src.height === 0) return null
        const out = document.createElement('canvas')
        out.width = src.width; out.height = src.height
        const ctx = out.getContext('2d')
        if (!ctx) return null
        ctx.fillStyle = hexColor
        ctx.fillRect(0, 0, out.width, out.height)
        ctx.globalCompositeOperation = 'destination-in'
        ctx.drawImage(src, 0, 0)
        return out
      } catch (e) {
        console.warn('[Canvas] tintCanvas failed:', e)
        return null
      }
    }

    // ── UNSAVED BADGE ─────────────────────────────────────────────────────────
    function updateUnsaved(hasContent) {
      const badge = unsavedBadgeRef.current
      if (!badge) return
      badge.style.display = hasContent ? 'flex' : 'none'
    }

    function canvasHasPixels(cvs, ctx) {
      if (!cvs || cvs.width === 0 || cvs.height === 0) return false
      const d = ctx.getImageData(0, 0, cvs.width, cvs.height).data
      for (let i = 3; i < d.length; i += 4) if (d[i] > 10) return true
      return false
    }

    function checkHasLiveContent() {
      if (liveCountMarkers.length > 0) return true
      if (activeRect && (activeRect.maxX - activeRect.minX) >= 2 && (activeRect.maxY - activeRect.minY) >= 2) return true
      if (activePoly && activePoly.points.length > 0) return true
      if (liveLFLines.length > 0 || (activeLFLine && activeLFLine.points.length > 0)) return true
      if (liveTextLabels.length > 0) return true
      const hd = liveHlCtx.getImageData(0, 0, liveHlCanvas.width, liveHlCanvas.height).data
      for (let i = 3; i < hd.length; i += 4) if (hd[i] > 10) return true
      return false
    }

    // ── TOAST ─────────────────────────────────────────────────────────────────
    function showToast(msg, isError = false) {
      let t = document.getElementById('ct-toast')
      if (!t) {
        t = document.createElement('div')
        t.id = 'ct-toast'
        t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);padding:8px 18px;border-radius:20px;font-size:13px;font-weight:600;z-index:9999;pointer-events:none;transition:opacity 0.3s;'
        document.body.appendChild(t)
      }
      t.textContent = msg
      t.style.background = isError ? '#ef4444' : '#4ade80'
      t.style.color = isError ? '#fff' : '#000'
      t.style.opacity = '1'
      clearTimeout(t._timer)
      t._timer = setTimeout(() => { t.style.opacity = '0' }, 2500)
    }

    // ── INPUT ─────────────────────────────────────────────────────────────────
    function s2i(sx, sy) {
      const z = activePage.zoom, p = activePage.pan
      return {x: (sx - p.x) / z, y: (sy - p.y) / z}
    }

    // Whole-image-pixel version of s2i — used by the rectangle tool so its
    // bounds always land on exact pixel boundaries. A rectangle fillRect'd
    // at fractional coordinates gets anti-aliased along its edges, so the
    // SF actually counted once it's baked (a real pixel scan of what got
    // rasterized) can end up visibly different from the exact geometric SF
    // shown live while sizing it — snapping bounds to whole pixels up front
    // means both figures are always computed from the same crisp rectangle.
    function s2iSnapped(sx, sy) {
      const pt = s2i(sx, sy)
      return { x: Math.round(pt.x), y: Math.round(pt.y) }
    }

    // Snaps `pt` to the nearest 45°/90° direction from `base`, at the same
    // distance from it — holding Shift while placing an LF or Polygon point
    // locks that segment to a straight horizontal/vertical/diagonal run
    // instead of whatever angle the mouse happens to be at. Works the same
    // in screen or image space (uniform zoom preserves angles either way),
    // so it's used both for the live rubber-band preview (screen coords)
    // and the point actually committed on click (image coords).
    function snapToAngle(base, pt) {
      const dx = pt.x - base.x, dy = pt.y - base.y
      const dist = Math.hypot(dx, dy)
      if (dist === 0) return pt
      const step = Math.PI / 4
      const angle = Math.round(Math.atan2(dy, dx) / step) * step
      return { x: base.x + Math.cos(angle) * dist, y: base.y + Math.sin(angle) * dist }
    }

    function getOffset(e) {
      const rect = drawEl.getBoundingClientRect()
      return {x: e.clientX - rect.left, y: e.clientY - rect.top}
    }

    function onDown(e) {
      if (!activePage) return
      const pos = getOffset(e)
      if (calibrating && e.button === 0) { handleCalibClick(pos.x, pos.y, e.shiftKey); return }
      if (e.button === 1 || e.altKey) {
        isPanning = true
        panStart = {x: e.clientX, y: e.clientY}
        drawEl.style.cursor = 'grabbing'; return
      }
      if (e.button === 0) {
        // Isolating a session (tap its card) and then editing/adding to it is
        // a common flow — the solo view renders a static snapshot, so leaving
        // it active while painting/placing markers means nothing you draw
        // shows up until it's cleared. Clear before either tool acts.
        if (soloSession) { soloSession = null; renderSessions() }
        if (tool === 'rect') {
          const pt = s2iSnapped(pos.x, pos.y)
          if (activeRect) {
            const handle = hitRectHandle(pos.x, pos.y)
            if (handle) { rectHandle = handle; rectFixed = rectAnchorForHandle(handle); return }
            if (pt.x >= activeRect.minX && pt.x <= activeRect.maxX && pt.y >= activeRect.minY && pt.y <= activeRect.maxY) {
              rectHandle = 'move'; rectMoveStart = pt; rectMoveOrig = {...activeRect}; return
            }
            // Clicking outside the active shape just finalizes it — that's
            // a deliberate "done adjusting" action, not the start of a new
            // rectangle, so an ordinary click-off doesn't leave a stray
            // sliver from the small pointer drift a real click always has.
            bakeActiveRect()
            return
          }
          activeRect = {minX: pt.x, minY: pt.y, maxX: pt.x, maxY: pt.y}
          rectFixed = {x: pt.x, y: pt.y}
          rectHandle = 'se'
          drawActiveRectPreview(); updateSFDisplay()
          return
        }
        if (tool === 'poly') {
          const pt = s2i(pos.x, pos.y)
          if (activePoly && activePoly.closed) {
            const vIdx = hitPolyVertex(pos.x, pos.y)
            if (vIdx !== null) { polyDragMode = 'vertex'; polyVertexIdx = vIdx; return }
            if (pointInPolygon(pt, activePoly.points)) {
              polyDragMode = 'move'; polyMoveStart = pt; polyMoveOrig = activePoly.points.map(p => ({...p})); return
            }
            // Same "click outside finalizes, doesn't start a new one" rule as rect.
            bakePolygon()
            return
          }
          if (activePoly && !activePoly.closed) {
            // Clicking back on the first vertex closes the loop instead of
            // adding a duplicate point on top of it.
            if (activePoly.points.length >= 3) {
              const first = activePoly.points[0]
              const sx = first.x * activePage.zoom + activePage.pan.x
              const sy = first.y * activePage.zoom + activePage.pan.y
              if (Math.hypot(pos.x - sx, pos.y - sy) < 16) {
                activePoly.closed = true
                drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(true)
                return
              }
            }
            const prevVertex = activePoly.points[activePoly.points.length - 1]
            activePoly.points.push(e.shiftKey ? snapToAngle(prevVertex, pt) : pt)
            drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(true)
            return
          }
          activePoly = {points: [pt], closed: false}
          drawActivePolyPreview(); updateUnsaved(true)
          return
        }
        if (tool === 'lf') {
          const pt = s2i(pos.x, pos.y)
          if (activeLFLine && activeLFLine.finished) {
            const vIdx = hitLFVertex(pos.x, pos.y)
            if (vIdx !== null) { lfDragMode = 'vertex'; lfVertexIdx = vIdx; return }
            if (hitLFLineBody(pos.x, pos.y)) {
              lfDragMode = 'move'; lfMoveStart = pt; lfMoveOrig = activeLFLine.points.map(p => ({...p})); return
            }
            // Same "click outside finalizes, doesn't start a new one" rule as rect/poly.
            commitLFLine()
            return
          }
          if (activeLFLine && !activeLFLine.finished) {
            // Clicking back on the last vertex finishes the line instead of
            // adding a duplicate point on top of it.
            if (activeLFLine.points.length >= 2) {
              const last = activeLFLine.points[activeLFLine.points.length - 1]
              const sx = last.x * activePage.zoom + activePage.pan.x
              const sy = last.y * activePage.zoom + activePage.pan.y
              if (Math.hypot(pos.x - sx, pos.y - sy) < 16) {
                activeLFLine.finished = true
                drawActiveLFPreview(); updateUnsaved(true)
                return
              }
            }
            const prevVertex = activeLFLine.points[activeLFLine.points.length - 1]
            activeLFLine.points.push(e.shiftKey ? snapToAngle(prevVertex, pt) : pt)
            drawActiveLFPreview(); updateUnsaved(true)
            return
          }
          const committedIdx = hitCommittedLFLine(pos.x, pos.y)
          if (committedIdx !== -1) {
            const [line] = liveLFLines.splice(committedIdx, 1)
            activeLFLine = { points: line.points.map(p => ({ ...p })), finished: true }
            pickColor(line.color)
            drawActiveLFPreview(); drawMarkersLayer(); updateUnsaved(true)
            return
          }
          activeLFLine = {points: [pt], finished: false}
          drawActiveLFPreview(); updateUnsaved(true)
          return
        }
        if (tool === 'count') {
          const hit = liveCountMarkers.findIndex(m => {
            const sx = m.x * activePage.zoom + activePage.pan.x
            const sy = m.y * activePage.zoom + activePage.pan.y
            return Math.hypot(pos.x - sx, pos.y - sy) < 20
          })
          if (hit !== -1) {
            liveCountMarkers.splice(hit, 1)
            liveCountMarkers.forEach((m, i) => m.num = i + 1)
            drawMarkersLayer(); updateUnsaved(true); return
          }
          placeCountMarker(pos.x, pos.y); return
        }
        if (tool === 'text') {
          // An editor is already open — the textarea sits on top of drawEl
          // over its own box, so reaching this handler at all means the
          // click landed OUTSIDE it. Same "click outside just finalizes,
          // doesn't start a new one" rule as Rectangle/Polygon/LF: commit
          // and stop, rather than committing AND also starting a brand new
          // box right under the same click (which used to also silently
          // lose whatever was just typed — openTextEditor had nothing that
          // committed the box it was stealing focus from).
          if (textEditId != null) { commitTextLabel(); return }
          const handleHit = hitTextBoxHandle(pos.x, pos.y)
          if (handleHit?.handle === 'rotate') {
            textRotateBoxId = handleHit.box.id
            return
          }
          if (handleHit) {
            textResizeBoxId = handleHit.box.id
            textResizeOrig = {minX: handleHit.box.minX, minY: handleHit.box.minY, maxX: handleHit.box.maxX, maxY: handleHit.box.maxY, fontSize: handleHit.box.fontSize, rotation: handleHit.box.rotation || 0}
            textResizeFixed = textResizeAnchor(handleHit.box, handleHit.handle)
            return
          }
          const hit = hitTextBox(pos.x, pos.y)
          if (hit) {
            // Don't decide edit-vs-move yet — see onMove/onUp: a plain
            // click (no movement before mouseup) opens the text editor,
            // an actual drag moves the box instead.
            textDragBoxId = hit.id
            textDragMoved = false
            textDragStart = s2i(pos.x, pos.y)
            textDragOrig = {minX: hit.minX, minY: hit.minY, maxX: hit.maxX, maxY: hit.maxY}
            textDownScreenPos = {x: pos.x, y: pos.y}
            return
          }
          const pt = s2i(pos.x, pos.y)
          creatingTextBox = {minX: pt.x, minY: pt.y, maxX: pt.x, maxY: pt.y}
          textCreateFixed = pt
          drawActiveTextBoxPreview()
          return
        }
        isPainting = true; lastPenPt = null
        undoStack.push({
          hl:  liveHlCtx.getImageData(0, 0, liveHlCanvas.width, liveHlCanvas.height),
          pen: livePenCtx.getImageData(0, 0, livePenCanvas.width, livePenCanvas.height),
          cnt: [...liveCountMarkers],
          lf:  snapshotLFLines(),
          txt: [...liveTextLabels],
        })
        if (undoStack.length > MAX_UNDO) undoStack.shift()
        const pt = s2i(pos.x, pos.y)
        doPaint(pt.x, pt.y, null); lastPenPt = pt; paintStrokeStartPt = pt
      }
    }

    function onMove(e) {
      const pos = getOffset(e)
      const ring = cursorRingRef.current
      lastMouseScreenPos = pos
      trackEdgePan(pos, e.shiftKey)

      if (calibrating) {
        // Snap the still-being-dragged second point to 45/90 while Shift is
        // held, same convention as LF/Polygon placement — snapToAngle is
        // pure geometry (distance/angle relative to a fixed base point), so
        // it works the same in screen space as image space as long as zoom
        // is uniform, which it always is here (a single scalar, no
        // separate x/y scale).
        if (e.shiftKey && calibPt1 && activePage) {
          const z = activePage.zoom, p = activePage.pan
          const base = {x: calibPt1.x * z + p.x, y: calibPt1.y * z + p.y}
          calibMousePos = snapToAngle(base, {x: pos.x, y: pos.y})
        } else {
          calibMousePos = {x: pos.x, y: pos.y}
        }
        drawCalibLine()
        ring.style.display = 'none'; return
      }

      if (tool === 'count') {
        ring.style.display = 'none'
        if (activePage) {
          const prev = hoveredMarkerId
          const hit = liveCountMarkers.find(m => {
            const sx = m.x * activePage.zoom + activePage.pan.x
            const sy = m.y * activePage.zoom + activePage.pan.y
            return Math.hypot(pos.x - sx, pos.y - sy) < 20
          })
          hoveredMarkerId = hit?.id || null
          if (hoveredMarkerId !== prev) drawMarkersLayer()
          drawEl.style.cursor = hoveredMarkerId ? 'pointer' : 'crosshair'
        }
      } else if (tool === 'rect') {
        ring.style.display = 'none'
        if (activePage && !rectHandle) {
          const h = hitRectHandle(pos.x, pos.y)
          if (h) {
            drawEl.style.cursor = (h === 'nw' || h === 'se') ? 'nwse-resize' : 'nesw-resize'
          } else {
            const pt = s2i(pos.x, pos.y)
            const inside = activeRect && pt.x >= activeRect.minX && pt.x <= activeRect.maxX
              && pt.y >= activeRect.minY && pt.y <= activeRect.maxY
            drawEl.style.cursor = inside ? 'move' : 'crosshair'
          }
        }
      } else if (tool === 'poly') {
        ring.style.display = 'none'
        if (activePage && !polyDragMode) {
          if (activePoly && activePoly.closed) {
            const vIdx = hitPolyVertex(pos.x, pos.y)
            if (vIdx !== null) {
              drawEl.style.cursor = 'pointer'
            } else {
              const pt = s2i(pos.x, pos.y)
              drawEl.style.cursor = pointInPolygon(pt, activePoly.points) ? 'move' : 'crosshair'
            }
          } else {
            drawEl.style.cursor = 'crosshair'
            // Rubber-band preview of the next segment while still placing
            // points — snapped to a 45°/90° direction from the last vertex
            // while Shift is held, matching what a click will actually place.
            if (activePoly) {
              let previewPos = pos
              if (e.shiftKey && activePoly.points.length > 0) {
                const last = activePoly.points[activePoly.points.length - 1]
                const z = activePage.zoom, p = activePage.pan
                previewPos = snapToAngle({x: last.x * z + p.x, y: last.y * z + p.y}, pos)
              }
              drawActivePolyPreview(previewPos)
            }
          }
        }
      } else if (tool === 'lf') {
        ring.style.display = 'none'
        if (activePage && !lfDragMode) {
          if (activeLFLine && activeLFLine.finished) {
            const vIdx = hitLFVertex(pos.x, pos.y)
            if (vIdx !== null) {
              drawEl.style.cursor = 'pointer'
            } else {
              drawEl.style.cursor = hitLFLineBody(pos.x, pos.y) ? 'move' : 'crosshair'
            }
          } else {
            drawEl.style.cursor = 'crosshair'
            // Rubber-band preview of the next segment while still placing
            // points — snapped to a 45°/90° direction from the last vertex
            // while Shift is held, matching what a click will actually place.
            if (activeLFLine) {
              let previewPos = pos
              if (e.shiftKey && activeLFLine.points.length > 0) {
                const last = activeLFLine.points[activeLFLine.points.length - 1]
                const z = activePage.zoom, p = activePage.pan
                previewPos = snapToAngle({x: last.x * z + p.x, y: last.y * z + p.y}, pos)
              }
              drawActiveLFPreview(previewPos)
            }
          }
        }
      } else if (tool === 'text') {
        ring.style.display = 'none'
        if (activePage && !creatingTextBox && !textDragBoxId && !textResizeBoxId && !textRotateBoxId) {
          const handleHover = hitTextBoxHandle(pos.x, pos.y)
          const bodyHover = handleHover ? null : hitTextBox(pos.x, pos.y)
          if (handleHover?.handle === 'rotate') {
            drawEl.style.cursor = 'grab'
          } else if (handleHover) {
            drawEl.style.cursor = (handleHover.handle === 'nw' || handleHover.handle === 'se') ? 'nwse-resize' : 'nesw-resize'
          } else {
            drawEl.style.cursor = bodyHover ? 'pointer' : 'crosshair'
          }
          // Redraw only on an actual change — the dashed outline/handles
          // are hover-only (see drawMarkersLayer) so they clear the moment
          // the pointer leaves a box instead of sticking around forever.
          const nowHoverId = (handleHover ? handleHover.box.id : bodyHover?.id) ?? null
          if (nowHoverId !== hoveredTextBoxId) { hoveredTextBoxId = nowHoverId; drawMarkersLayer() }
        }
      } else {
        ring.style.width  = brushSize * 2 + 'px'
        ring.style.height = brushSize * 2 + 'px'
        ring.style.left   = pos.x + 'px'; ring.style.top = pos.y + 'px'
        ring.style.display = activePage ? 'block' : 'none'
        ring.style.border = tool === 'highlight' ? '2px solid rgba(250,204,21,0.7)' :
                            tool === 'pen'        ? '2px solid rgba(96,165,250,0.8)' :
                                                    '2px solid rgba(248,113,113,0.8)'
      }

      if (isPanning) {
        panByScreenDelta(e.clientX - panStart.x, e.clientY - panStart.y)
        panStart = {x: e.clientX, y: e.clientY}
        return
      }
      if (tool === 'rect' && rectHandle) {
        const pt = s2iSnapped(pos.x, pos.y)
        if (rectHandle === 'move') {
          const dx = pt.x - rectMoveStart.x, dy = pt.y - rectMoveStart.y
          activeRect.minX = rectMoveOrig.minX + dx; activeRect.maxX = rectMoveOrig.maxX + dx
          activeRect.minY = rectMoveOrig.minY + dy; activeRect.maxY = rectMoveOrig.maxY + dy
        } else {
          if (e.shiftKey) {
            // Same square-constraint idea as snapToAngle's 45/90 snap for
            // poly/LF — drag from the fixed opposite corner, but clamp the
            // dragged corner's distance on the shorter axis to match the
            // longer one, keeping each axis's own sign so the square grows
            // toward wherever the pointer actually is.
            const dx = pt.x - rectFixed.x, dy = pt.y - rectFixed.y
            const side = Math.max(Math.abs(dx), Math.abs(dy))
            const ex = rectFixed.x + (dx < 0 ? -side : side)
            const ey = rectFixed.y + (dy < 0 ? -side : side)
            activeRect.minX = Math.min(rectFixed.x, ex); activeRect.maxX = Math.max(rectFixed.x, ex)
            activeRect.minY = Math.min(rectFixed.y, ey); activeRect.maxY = Math.max(rectFixed.y, ey)
          } else {
            activeRect.minX = Math.min(rectFixed.x, pt.x); activeRect.maxX = Math.max(rectFixed.x, pt.x)
            activeRect.minY = Math.min(rectFixed.y, pt.y); activeRect.maxY = Math.max(rectFixed.y, pt.y)
          }
        }
        drawActiveRectPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'poly' && polyDragMode) {
        const pt = s2i(pos.x, pos.y)
        if (polyDragMode === 'move') {
          const dx = pt.x - polyMoveStart.x, dy = pt.y - polyMoveStart.y
          activePoly.points = polyMoveOrig.map(p => ({x: p.x + dx, y: p.y + dy}))
        } else {
          activePoly.points[polyVertexIdx] = pt
        }
        drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'lf' && lfDragMode) {
        let pt = s2i(pos.x, pos.y)
        if (lfDragMode === 'move') {
          const dx = pt.x - lfMoveStart.x, dy = pt.y - lfMoveStart.y
          activeLFLine.points = lfMoveOrig.map(p => ({x: p.x + dx, y: p.y + dy}))
        } else {
          // Snapped relative to whichever neighbor stays put — the previous
          // point normally, or the next one when dragging the first vertex
          // (no previous point to anchor against) — same convention as
          // placing a new point (snapToAngle(prevVertex, pt)).
          if (e.shiftKey) {
            const anchor = activeLFLine.points[lfVertexIdx - 1] || activeLFLine.points[lfVertexIdx + 1]
            if (anchor) pt = snapToAngle(anchor, pt)
          }
          activeLFLine.points[lfVertexIdx] = pt
        }
        drawActiveLFPreview(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'text' && creatingTextBox) {
        const pt = s2i(pos.x, pos.y)
        creatingTextBox.minX = Math.min(textCreateFixed.x, pt.x); creatingTextBox.maxX = Math.max(textCreateFixed.x, pt.x)
        creatingTextBox.minY = Math.min(textCreateFixed.y, pt.y); creatingTextBox.maxY = Math.max(textCreateFixed.y, pt.y)
        drawActiveTextBoxPreview()
        return
      }
      if (tool === 'text' && textRotateBoxId) {
        if (liveTextLabels.some(t => t.id === textRotateBoxId)) {
          rotateTextBox(textRotateBoxId, pos.x, pos.y, e.shiftKey)
          drawMarkersLayer()
        }
        return
      }
      if (tool === 'text' && textResizeBoxId) {
        if (liveTextLabels.some(t => t.id === textResizeBoxId)) {
          const pt = s2i(pos.x, pos.y)
          resizeTextBox(textResizeBoxId, textResizeOrig, textResizeFixed, pt)
          drawMarkersLayer()
        }
        return
      }
      if (tool === 'text' && textDragBoxId) {
        if (liveTextLabels.some(t => t.id === textDragBoxId)) {
          // A plain click (mouseup with no real movement) is meant to open
          // the editor, not nudge the box a pixel — only start actually
          // moving it once the pointer has cleared a small jitter threshold.
          if (!textDragMoved && Math.hypot(pos.x - textDownScreenPos.x, pos.y - textDownScreenPos.y) > 5) textDragMoved = true
          if (textDragMoved) {
            const pt = s2i(pos.x, pos.y)
            moveTextBox(textDragBoxId, textDragOrig, pt.x - textDragStart.x, pt.y - textDragStart.y)
            drawMarkersLayer()
          }
        }
        return
      }
      if (isPainting) {
        let pt = s2i(pos.x, pos.y)
        if (e.shiftKey && paintStrokeStartPt && (tool === 'highlight' || tool === 'erase')) {
          pt = snapToAngle(paintStrokeStartPt, pt)
        }
        doPaint(pt.x, pt.y, lastPenPt); lastPenPt = pt
      }
    }

    function onUp() {
      rectHandle = null
      polyDragMode = null; polyVertexIdx = null
      lfDragMode = null; lfVertexIdx = null
      if (creatingTextBox) finalizeTextBoxCreation()
      if (textRotateBoxId) {
        updateUnsaved(checkHasLiveContent())
        textRotateBoxId = null
      }
      if (textResizeBoxId) {
        updateUnsaved(checkHasLiveContent())
        textResizeBoxId = null; textResizeFixed = null; textResizeOrig = null
      }
      if (textDragBoxId) {
        const box = liveTextLabels.find(t => t.id === textDragBoxId)
        if (box && !textDragMoved) openTextEditor(box, false)
        else if (box) updateUnsaved(checkHasLiveContent())
        textDragBoxId = null; textDragMoved = false; textDragStart = null; textDragOrig = null
      }
      // Harmless if a poly/LF line is still mid-placement (not closed/
      // finished) — the very next mousemove immediately restarts it via
      // trackEdgePan(), since edgePanEligible() still covers that case.
      stopEdgePan()
      if (isPainting) {
        isPainting = false; lastPenPt = null; paintStrokeStartPt = null
        cancelAnimationFrame(rafId); rafId = 0
        clipLiveHLAgainstSessions()
        redrawAll(); updateSF()
        if (checkHasLiveContent()) updateUnsaved(true)
      }
      isPanning = false; drawEl.style.cursor = 'crosshair'
    }

    function onLeave() {
      if (cursorRingRef.current) cursorRingRef.current.style.display = 'none'
      drawCtx.clearRect(0, 0, cW, cH)
      // An active rectangle/polygon lives on this same canvas — the pointer
      // leaving to click a sidebar color/tool shouldn't hide it, and
      // redrawing here also picks up any color change made while hovering
      // the sidebar.
      if (activeRect) drawActiveRectPreview()
      if (creatingTextBox) drawActiveTextBoxPreview()
      // The pointer left the canvas entirely — nothing left to hover.
      if (hoveredTextBoxId != null && !textResizeBoxId && !textDragBoxId) {
        hoveredTextBoxId = null; drawMarkersLayer()
      }
      // On iPad, Apple Pencil hover fires this exact mouseleave event
      // whenever the pencil lifts out of hover range (~1 inch) while still
      // positioned over the canvas in x/y — it's not a reliable "user is
      // done" signal there the way a mouse actually leaving the canvas
      // (e.g. to click a sidebar swatch) is on desktop. So auto-finishing
      // the shape on leave only applies off iPad; on iPad, tapping the
      // closing point or switching tools (which already bakes the active
      // polygon/LF line — see setTool) are the ways to finish instead.
      if (!isIPad && activePoly) {
        // Still placing points and the pointer left the canvas entirely —
        // treat that as "done placing points" per the user's request:
        // close it if it's a valid shape already, else there's nothing
        // sensible to keep (can't close a 1-2 point line into an area).
        if (!activePoly.closed) {
          if (activePoly.points.length >= 3) activePoly.closed = true
          else activePoly = null
        }
        drawActivePolyPreview()
      }
      if (!isIPad && activeLFLine) {
        // Same idea as the polygon: pointer leaving the canvas while still
        // placing points finishes it if it's a valid line already (2+
        // points), else there's nothing meaningful to keep.
        if (!activeLFLine.finished) {
          if (activeLFLine.points.length >= 2) activeLFLine.finished = true
          else activeLFLine = null
        }
        drawActiveLFPreview()
      }
      if (hoveredMarkerId !== null) { hoveredMarkerId = null; drawMarkersLayer() }
    }

    // ── SMOOTH STROKE PAINTING ────────────────────────────────────────────────
    function doPaint(ix, iy, prev) {
      const r = brushSize / activePage.zoom
      if (tool === 'highlight') {
        liveHlCtx.save()
        liveHlCtx.strokeStyle = activeColor
        liveHlCtx.lineWidth = r * 2
        liveHlCtx.lineCap = liveHlCtx.lineJoin = 'round'
        liveHlCtx.globalCompositeOperation = 'source-over'
        liveHlCtx.beginPath()
        liveHlCtx.moveTo(prev ? prev.x : ix, prev ? prev.y : iy)
        liveHlCtx.lineTo(ix, iy)
        liveHlCtx.stroke()
        liveHlCtx.restore()
        scheduleRedraw()
      } else if (tool === 'pen') {
        livePenCtx.save()
        livePenCtx.strokeStyle = activeColor
        livePenCtx.lineWidth = Math.max(1, r * 0.5)
        livePenCtx.lineCap = livePenCtx.lineJoin = 'round'
        livePenCtx.globalCompositeOperation = 'source-over'
        livePenCtx.beginPath()
        livePenCtx.moveTo(prev ? prev.x : ix, prev ? prev.y : iy)
        livePenCtx.lineTo(ix, iy)
        livePenCtx.stroke()
        livePenCtx.restore()
        scheduleRedraw()
      } else {
        for (const ctx of [liveHlCtx, livePenCtx]) {
          ctx.save()
          ctx.globalCompositeOperation = 'destination-out'
          ctx.strokeStyle = 'rgba(0,0,0,1)'
          ctx.lineWidth = r * 2
          ctx.lineCap = ctx.lineJoin = 'round'
          ctx.beginPath()
          ctx.moveTo(prev ? prev.x : ix, prev ? prev.y : iy)
          ctx.lineTo(ix, iy)
          ctx.stroke()
          ctx.restore()
        }
        // LF lines are vector data (liveLFLines), drawn on a separate layer
        // from these two pixel canvases — the destination-out strokes above
        // never touch them, so without this an LF line could only ever be
        // removed one-at-a-time via Undo while the LF tool itself was
        // selected (and Paint More didn't even auto-select it for an
        // LF-only session — see startPaintEdit). Erasing near either
        // endpoint of the current stroke removes the whole line it belongs
        // to, same granularity as everything else the eraser does.
        if (liveLFLines.length > 0) {
          const testPts = prev ? [prev, { x: ix, y: iy }] : [{ x: ix, y: iy }]
          const before = liveLFLines.length
          liveLFLines = liveLFLines.filter(line => {
            for (const pt of testPts) {
              if (line.points.length === 1) {
                if (Math.hypot(pt.x - line.points[0].x, pt.y - line.points[0].y) < r) return false
                continue
              }
              for (let i = 1; i < line.points.length; i++) {
                if (distToSegment(pt, line.points[i - 1], line.points[i]) < r) return false
              }
            }
            return true
          })
          if (liveLFLines.length !== before) drawMarkersLayer()
        }
        scheduleRedraw()
      }
    }

    // ── ZOOM & PAN ────────────────────────────────────────────────────────────
    // Phase 3: on tiled iPad pages, OSD owns the base image and its viewport
    // is the single source of truth for activePage.zoom/pan (see the
    // update-viewport handler in setupOsdViewer) — so every navigation input
    // below has to drive OSD's viewport instead of mutating activePage
    // directly there. These two helpers are the only place that decides
    // which path to take; every call site below just calls them.
    function zoomAtScreenPoint(f, sx, sy) {
      // Count markers move under the cursor as the view zooms, but
      // hoveredMarkerId only gets (re)computed on an actual pointer move —
      // without this, a marker that was hovered before a scroll/pinch zoom
      // keeps rendering "hovered" (its red/X highlight) even though it's no
      // longer under the cursor, looking like it randomly pops up. Clearing
      // it here and letting the next real pointer move re-evaluate fresh
      // avoids that stale state.
      if (hoveredMarkerId !== null) { hoveredMarkerId = null; drawMarkersLayer() }
      if (osdViewer) {
        const refPoint = osdViewer.viewport.pointFromPixel(new OpenSeadragon.Point(sx, sy), true)
        osdViewer.viewport.zoomBy(f, refPoint, true)
        return
      }
      activePage.pan.x = sx - (sx - activePage.pan.x) * f
      activePage.pan.y = sy - (sy - activePage.pan.y) * f
      activePage.zoom *= f
      scheduleRedraw()
    }

    function panByScreenDelta(dx, dy) {
      if (osdViewer) {
        // viewport.panBy moves the CAMERA by delta, which is the opposite of
        // "drag right to move the content right" — negate so dragging/pinch-
        // translating tracks the finger instead of running away from it.
        const delta = osdViewer.viewport.deltaPointsFromPixels(new OpenSeadragon.Point(-dx, -dy), true)
        osdViewer.viewport.panBy(delta, true)
        return
      }
      activePage.pan.x += dx
      activePage.pan.y += dy
      scheduleRedraw()
    }

    // ── EDGE AUTO-PAN ────────────────────────────────────────────────────────
    // While actively dragging a rectangle/polygon/LF-line handle, or still
    // placing a polygon/LF line's next point (mouse only — touch has no
    // hover state to speak of), the point actually needed next can be past
    // the edge of the visible canvas, especially zoomed into a large sheet.
    // Releasing the tool, panning manually, and resuming isn't an option
    // for a drag, and is clumsy for polygon/LF's click-to-place model — so
    // instead the view auto-pans while the pointer/pencil sits near an
    // edge, continuing whichever shape is active, until it's finalized or
    // the pointer moves back inside. Works the same for mouse and
    // touch/pencil, both driving it through trackEdgePan()/edgePanTick().
    const EDGE_PAN_ZONE = 50        // px from the canvas edge that starts panning
    const EDGE_PAN_MAX_SPEED = 16   // px/frame at the very edge

    let edgePanRafId = 0
    let edgePanPos = null        // last known {x, y}, drawEl-local screen space
    let edgePanShiftKey = false

    function edgePanEligible() {
      return (tool === 'rect' && !!rectHandle) ||
             (tool === 'poly' && (!!polyDragMode || (activePoly && !activePoly.closed))) ||
             (tool === 'lf' && (!!lfDragMode || (activeLFLine && !activeLFLine.finished))) ||
             (tool === 'text' && (!!creatingTextBox || !!textRotateBoxId || !!textResizeBoxId || !!textDragBoxId)) ||
             (tool === 'erase' && (isPainting || touchPainting))
    }

    // Re-applies whichever shape is currently active at the given (screen-
    // space) position — the same branches onMove/onTouchMove already run
    // for a real pointer event, intentionally duplicated here (rather than
    // shared) so this tick loop can never change how an ordinary,
    // non-edge-panning drag behaves.
    function edgePanContinueShape(pos, shiftKey) {
      if (tool === 'rect' && rectHandle) {
        const pt = s2iSnapped(pos.x, pos.y)
        if (rectHandle === 'move') {
          const dx = pt.x - rectMoveStart.x, dy = pt.y - rectMoveStart.y
          activeRect.minX = rectMoveOrig.minX + dx; activeRect.maxX = rectMoveOrig.maxX + dx
          activeRect.minY = rectMoveOrig.minY + dy; activeRect.maxY = rectMoveOrig.maxY + dy
        } else if (shiftKey) {
          const dx = pt.x - rectFixed.x, dy = pt.y - rectFixed.y
          const side = Math.max(Math.abs(dx), Math.abs(dy))
          const ex = rectFixed.x + (dx < 0 ? -side : side)
          const ey = rectFixed.y + (dy < 0 ? -side : side)
          activeRect.minX = Math.min(rectFixed.x, ex); activeRect.maxX = Math.max(rectFixed.x, ex)
          activeRect.minY = Math.min(rectFixed.y, ey); activeRect.maxY = Math.max(rectFixed.y, ey)
        } else {
          activeRect.minX = Math.min(rectFixed.x, pt.x); activeRect.maxX = Math.max(rectFixed.x, pt.x)
          activeRect.minY = Math.min(rectFixed.y, pt.y); activeRect.maxY = Math.max(rectFixed.y, pt.y)
        }
        drawActiveRectPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'poly' && polyDragMode) {
        const pt = s2i(pos.x, pos.y)
        if (polyDragMode === 'move') {
          const dx = pt.x - polyMoveStart.x, dy = pt.y - polyMoveStart.y
          activePoly.points = polyMoveOrig.map(p => ({x: p.x + dx, y: p.y + dy}))
        } else {
          activePoly.points[polyVertexIdx] = pt
        }
        drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'poly' && activePoly && !activePoly.closed) {
        let previewPos = pos
        if (shiftKey && activePoly.points.length > 0) {
          const last = activePoly.points[activePoly.points.length - 1]
          const z = activePage.zoom, p = activePage.pan
          previewPos = snapToAngle({x: last.x * z + p.x, y: last.y * z + p.y}, pos)
        }
        drawActivePolyPreview(previewPos)
        return
      }
      if (tool === 'lf' && lfDragMode) {
        let pt = s2i(pos.x, pos.y)
        if (lfDragMode === 'move') {
          const dx = pt.x - lfMoveStart.x, dy = pt.y - lfMoveStart.y
          activeLFLine.points = lfMoveOrig.map(p => ({x: p.x + dx, y: p.y + dy}))
        } else {
          if (shiftKey) {
            const anchor = activeLFLine.points[lfVertexIdx - 1] || activeLFLine.points[lfVertexIdx + 1]
            if (anchor) pt = snapToAngle(anchor, pt)
          }
          activeLFLine.points[lfVertexIdx] = pt
        }
        drawActiveLFPreview(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'lf' && activeLFLine && !activeLFLine.finished) {
        let previewPos = pos
        if (shiftKey && activeLFLine.points.length > 0) {
          const last = activeLFLine.points[activeLFLine.points.length - 1]
          const z = activePage.zoom, p = activePage.pan
          previewPos = snapToAngle({x: last.x * z + p.x, y: last.y * z + p.y}, pos)
        }
        drawActiveLFPreview(previewPos)
        return
      }
      if (tool === 'text' && creatingTextBox) {
        const pt = s2i(pos.x, pos.y)
        creatingTextBox.minX = Math.min(textCreateFixed.x, pt.x); creatingTextBox.maxX = Math.max(textCreateFixed.x, pt.x)
        creatingTextBox.minY = Math.min(textCreateFixed.y, pt.y); creatingTextBox.maxY = Math.max(textCreateFixed.y, pt.y)
        drawActiveTextBoxPreview()
        return
      }
      if (tool === 'text' && textRotateBoxId) {
        if (liveTextLabels.some(t => t.id === textRotateBoxId)) {
          rotateTextBox(textRotateBoxId, pos.x, pos.y, shiftKey)
          drawMarkersLayer()
        }
        return
      }
      if (tool === 'text' && textResizeBoxId) {
        if (liveTextLabels.some(t => t.id === textResizeBoxId)) {
          const pt = s2i(pos.x, pos.y)
          resizeTextBox(textResizeBoxId, textResizeOrig, textResizeFixed, pt)
          drawMarkersLayer()
        }
        return
      }
      if (tool === 'text' && textDragBoxId) {
        if (liveTextLabels.some(t => t.id === textDragBoxId) && textDragMoved) {
          const pt = s2i(pos.x, pos.y)
          moveTextBox(textDragBoxId, textDragOrig, pt.x - textDragStart.x, pt.y - textDragStart.y)
          drawMarkersLayer()
        }
        return
      }
      // Erase is a continuous stroke, not a stored "shape" like the others
      // here — continuing it while edge-panning just means keep erasing at
      // the same screen position each tick, same as an ordinary paint move,
      // connecting from whichever last point the ACTUAL input source (mouse
      // vs. touch) left behind so the stroke stays unbroken through the pan.
      if (tool === 'erase' && (isPainting || touchPainting)) {
        const pt = s2i(pos.x, pos.y)
        if (isPainting) { doPaint(pt.x, pt.y, lastPenPt); lastPenPt = pt }
        else { doPaint(pt.x, pt.y, lastTouchPt); lastTouchPt = pt }
      }
    }

    // 0 in the dead zone (away from edges), ramping up to EDGE_PAN_MAX_SPEED
    // exactly at the edge itself. Near the near edge (small px), the
    // content needs to shift TOWARD that edge — e.g. near the left edge,
    // pan.x increases (see panByScreenDelta: activePage.pan.x += dx),
    // sliding the image right on screen so whatever was further left in
    // image-space scrolls into view — so this returns positive there, and
    // negative near the far edge (large px), the mirror case.
    function edgePanVelocityFor(px, dim) {
      if (px < EDGE_PAN_ZONE) return EDGE_PAN_MAX_SPEED * (1 - Math.max(0, px) / EDGE_PAN_ZONE)
      if (px > dim - EDGE_PAN_ZONE) return -EDGE_PAN_MAX_SPEED * (1 - Math.max(0, dim - px) / EDGE_PAN_ZONE)
      return 0
    }

    function edgePanTick() {
      if (!edgePanPos || !edgePanEligible()) { edgePanRafId = 0; return }
      const vx = edgePanVelocityFor(edgePanPos.x, cW)
      const vy = edgePanVelocityFor(edgePanPos.y, cH)
      if (vx || vy) {
        panByScreenDelta(vx, vy)
        edgePanContinueShape(edgePanPos, edgePanShiftKey)
      }
      edgePanRafId = requestAnimationFrame(edgePanTick)
    }

    // Called from onMove/onTouchMove on every real pointer position update —
    // starts the tick loop the first time it's eligible, and keeps it fed
    // with the latest position (the pointer itself may sit still right at
    // the edge for a while, but the loop still needs to know where "still"
    // is) for as long as it keeps running.
    function trackEdgePan(pos, shiftKey) {
      if (!edgePanEligible()) { stopEdgePan(); return }
      edgePanPos = pos
      edgePanShiftKey = shiftKey
      if (!edgePanRafId) edgePanRafId = requestAnimationFrame(edgePanTick)
    }

    function stopEdgePan() {
      if (edgePanRafId) { cancelAnimationFrame(edgePanRafId); edgePanRafId = 0 }
      edgePanPos = null
    }

    function onWheel(e) {
      e.preventDefault(); if (!activePage) return
      if (e.ctrlKey) {
        const f = e.deltaY < 0 ? 1.08 : 0.926
        const pos = getOffset(e)
        zoomAtScreenPoint(f, pos.x, pos.y); return
      }
      if (e.deltaX !== 0 || e.shiftKey) {
        panByScreenDelta(-e.deltaX * 1.5, -e.deltaY * 1.5); return
      }
      const f = e.deltaY < 0 ? 1.12 : 0.893
      const pos = getOffset(e)
      zoomAtScreenPoint(f, pos.x, pos.y)
    }

    function doZoom(f) {
      if (!activePage) return
      zoomAtScreenPoint(f, cW / 2, cH / 2)
    }

    // ── TOUCH ─────────────────────────────────────────────────────────────────
    // Apple Pencil fires touch events too; Safari's Touch.touchType ('stylus' vs
    // 'direct') is what lets us tell it apart from a finger for palm rejection.
    let lastTouchPt = null, touchPainting = false
    // Count tool: a second finger landing to start a pinch/pan fires its own
    // single-touch touchstart first (the first finger touching down before
    // the second one lands), which places a marker — this flags that so the
    // 2-finger handler below can undo it, mirroring how touchPainting already
    // gets undone for the other tools.
    let touchJustPlacedMarker = false
    let pinchLastDist = 0, pinchLastMid = null
    const MAX_ZOOM = (isSafari || isIPad) ? 3.0 : 10.0
    const MIN_ZOOM = 0.1

    // "Apple Pencil Only" (toggled on the Profile page, per-device via
    // localStorage — same pattern as the theme toggle): when on, a finger
    // touch can only pan (one finger) or pinch-zoom (two fingers, handled by
    // the existing two-finger branch below, unaffected) — it never paints,
    // erases, or places anything. Only a stylus touch still does that. Read
    // fresh on every touch rather than cached once at mount — this effect
    // only re-runs on [pageId, user?.id], so a `let` captured here would
    // keep whatever the toggle read as when the sheet was opened: flipping
    // it on the Profile page without actually leaving/reopening this sheet
    // left it stuck off, and a finger kept drawing exactly as if the
    // toggle had never been touched.
    function isPencilOnlyMode() {
      try { return localStorage.getItem('live-trak_pencil_only') === 'true' } catch { return false }
    }

    // Pencil double-tap-to-erase: Apple Pencil's own barrel double-tap
    // gesture (UIPencilInteraction) never reaches web content at all — Safari
    // exposes no event for it — so this recognizes two quick, near-stationary
    // taps of the Pencil TIP on the screen instead, as a substitute gesture.
    // A tap always paints normally the instant it starts (no added latency);
    // only once it lifts do we know it was short/still enough to be a "tap"
    // rather than a stroke, and only once a SECOND qualifying tap starts
    // nearby soon after do we retroactively undo the first tap's stray mark
    // and toggle the tool — this is the same "undo what the first touch did
    // once a second touch changes its meaning" pattern already used for the
    // two-finger pan/pinch handoff above.
    let stylusTapStartTime  = 0
    let stylusTapStartPos   = null
    let lastStylusTapEndTime = 0
    let lastStylusTapEndPos  = null
    const PENCIL_TAP_MAX_MS    = 200   // longer than this = a stroke, not a tap
    const PENCIL_TAP_MAX_PX    = 12    // moved more than this = a stroke, not a tap
    const PENCIL_DBLTAP_GAP_MS = 350   // max time between tap 1 lifting and tap 2 landing
    const PENCIL_DBLTAP_GAP_PX = 30    // max distance between the two taps

    // Discards whatever a soon-to-be-reclassified "first tap" just did, since
    // it turned out to be part of a double-tap gesture rather than a real
    // mark. Mirrors undoLast()'s own count-vs-canvas branching, plus a rect
    // tool case undoLast() doesn't cover: a fresh rect isn't in the undo
    // stack until it bakes, so a stray one-tap rect is discarded directly —
    // but only if it's still the zero-size one this tap just created; a real
    // rect the user was mid-adjusting (tapped a handle, no drag) is left alone.
    function undoStrayTap() {
      if (tool === 'rect') {
        if (activeRect && (activeRect.maxX - activeRect.minX) < 2 && (activeRect.maxY - activeRect.minY) < 2) {
          activeRect = null; rectHandle = null; drawActiveRectPreview(); updateSFDisplay()
        }
        return
      }
      if (tool === 'poly') {
        if (activePoly && !activePoly.closed) {
          // tap-1 started or extended the in-progress polygon — remove
          // just the point it added.
          activePoly.points.pop()
          if (activePoly.points.length === 0) activePoly = null
          drawActivePolyPreview(); updateSFDisplay()
        } else if (!activePoly) {
          // activePoly can only be null here if tap-1 was a "click outside"
          // that just baked a closed polygon (see onTouchStart) — undo that.
          undoLast()
        }
        return
      }
      if (tool === 'lf') {
        if (activeLFLine && !activeLFLine.finished) {
          activeLFLine.points.pop()
          if (activeLFLine.points.length === 0) activeLFLine = null
          drawActiveLFPreview()
        } else if (!activeLFLine) {
          // activeLFLine can only be null here if tap-1 was a "click
          // outside" that just committed a finished line — undo that.
          undoLast()
        }
        return
      }
      undoLast()
    }

    function findStylusTouch(touchList) {
      for (let i = 0; i < touchList.length; i++) {
        if (touchList[i].touchType === 'stylus') return touchList[i]
      }
      return null
    }

    function getTouchPos(e) {
      const rect = drawEl.getBoundingClientRect()
      const list = e.touches.length ? e.touches : e.changedTouches
      const t = findStylusTouch(list) || list[0]
      return {x: t.clientX - rect.left, y: t.clientY - rect.top}
    }

    function onTouchStart(e) {
      e.preventDefault(); if (!activePage) return
      const stylusTouch = findStylusTouch(e.touches)
      if (e.touches.length === 2 && !stylusTouch) {
        // A second finger landed — undo the stray dot (or count marker) the
        // first touch may have just placed, then switch to two-finger
        // pan/pinch-zoom.
        if (touchPainting) undoLast()
        if (touchJustPlacedMarker) { undoLast(); touchJustPlacedMarker = false }
        // Same race as the count marker above: the first finger's touchstart
        // fires (and starts a brand-new LF line) before the second finger
        // registers as a pinch. If that line never got past its first point,
        // it was never a real line the user meant to draw — discard it so
        // the next single tap starts fresh instead of extending this stray
        // point into an unintended segment.
        if (activeLFLine && !activeLFLine.finished && activeLFLine.points.length <= 1) {
          activeLFLine = null
          drawActiveLFPreview()
        } else if (activeLFLine && lfDragMode) {
          // The opposite problem from the stray-point case above: a REAL,
          // already-finished line whose vertex/body the first finger
          // happened to land on and start dragging before the second
          // finger arrived. Left "active" instead of committed here, it
          // stays exposed to the exact same race on every later pinch —
          // silently nudged a little further each time, which is what
          // made the LF/SF total look like it kept changing on its own
          // just from zooming. Commit it now, same as tapping elsewhere
          // or switching tools already does.
          commitLFLine()
        }
        // Same race for Rectangle (a tap-without-drag leaves a zero-size
        // activeRect, its corners all coincident at the touch point) and
        // Polygon (a stray 1-point activePoly) — undiscarded, the second
        // finger's later single-finger continuation (or the next real tap,
        // which often lands right back near that point) reads as grabbing
        // that stray shape's handle/vertex and starts resizing it instead
        // of leaving a blank canvas to start fresh on.
        if (activeRect && (activeRect.maxX - activeRect.minX) < 2 && (activeRect.maxY - activeRect.minY) < 2) {
          activeRect = null; rectFixed = null
          drawActiveRectPreview()
        } else if (activeRect && rectHandle) {
          // Same "real shape, not a stray point" race as the LF case above
          // — a rectangle that can cover most of the screen is an easy
          // target for a pinch gesture's first finger to land on. Bake it
          // rather than leave it draggable through the pinch.
          bakeActiveRect()
        }
        if (activePoly && !activePoly.closed && activePoly.points.length <= 1) {
          activePoly = null
          drawActivePolyPreview()
        } else if (activePoly && polyDragMode) {
          bakePolygon()
        }
        // Same race as above for the Text tool's own two live-drag states —
        // a stray in-progress creation drag is discarded (nothing to keep,
        // it isn't a box yet), and a real existing box mid-move is dropped
        // back in place rather than left drifting into the pinch.
        if (creatingTextBox) { creatingTextBox = null; textCreateFixed = null; drawCtx.clearRect(0, 0, cW, cH) }
        if (textLongPressTimer) { clearTimeout(textLongPressTimer); textLongPressTimer = null }
        if (textDragBoxId) { textDragBoxId = null; textDragMoved = false; textDragStart = null; textDragOrig = null }
        if (textResizeBoxId) { textResizeBoxId = null; textResizeFixed = null; textResizeOrig = null }
        if (textRotateBoxId) textRotateBoxId = null
        touchPainting = false; lastTouchPt = null; rectHandle = null
        polyDragMode = null; polyVertexIdx = null
        lfDragMode = null; lfVertexIdx = null
        const r = drawEl.getBoundingClientRect()
        const t0 = e.touches[0], t1 = e.touches[1]
        const mx = ((t0.clientX + t1.clientX) / 2) - r.left
        const my = ((t0.clientY + t1.clientY) / 2) - r.top
        pinchLastDist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY)
        pinchLastMid = {x: mx, y: my}
        return
      }
      // Single touch, or a pencil touch (with a resting palm alongside it).
      const pos = getTouchPos(e)
      if (calibrating) { handleCalibClick(pos.x, pos.y); return }
      if (isPencilOnlyMode() && !stylusTouch) {
        // A lone finger with Pencil-only markup on is almost always a
        // resting palm, not a deliberate gesture — nobody drags one finger
        // to pan while also holding a pencil down to draw. This used to
        // treat it as a one-finger pan, which is exactly what made a palm
        // resting on the glass drag the view around while trying to hold
        // still and draw. It's ignored entirely now: it doesn't draw, pan,
        // or place anything. Moving the view stays reserved for the
        // explicit two-finger gesture above.
        return
      }
      if (stylusTouch) {
        const now = Date.now()
        if (lastStylusTapEndPos &&
            (now - lastStylusTapEndTime) < PENCIL_DBLTAP_GAP_MS &&
            Math.hypot(pos.x - lastStylusTapEndPos.x, pos.y - lastStylusTapEndPos.y) < PENCIL_DBLTAP_GAP_PX) {
          // Second tap confirmed — this and the first tap were a double-tap,
          // not two intentional marks. Undo the first tap's stray mark and
          // toggle Erase, and this tap itself paints nothing.
          undoStrayTap()
          setTool(tool === 'erase' ? prevTool : 'erase')
          lastStylusTapEndTime = 0; lastStylusTapEndPos = null
          stylusTapStartTime = 0; stylusTapStartPos = null
          return
        }
        stylusTapStartTime = now
        stylusTapStartPos = {x: pos.x, y: pos.y}
      }
      touchJustPlacedMarker = false
      // See onDown — solo view is a static snapshot; leaving it active while
      // drawing/placing markers hides everything you do until it's cleared.
      if (soloSession) { soloSession = null; renderSessions() }
      if (tool === 'rect') {
        const pt = s2iSnapped(pos.x, pos.y)
        if (activeRect) {
          const handle = hitRectHandle(pos.x, pos.y)
          if (handle) { rectHandle = handle; rectFixed = rectAnchorForHandle(handle); return }
          if (pt.x >= activeRect.minX && pt.x <= activeRect.maxX && pt.y >= activeRect.minY && pt.y <= activeRect.maxY) {
            rectHandle = 'move'; rectMoveStart = pt; rectMoveOrig = {...activeRect}; return
          }
          // See onDown — tapping outside the active shape finalizes it
          // rather than starting a new one on the same tap.
          bakeActiveRect()
          return
        }
        activeRect = {minX: pt.x, minY: pt.y, maxX: pt.x, maxY: pt.y}
        rectFixed = {x: pt.x, y: pt.y}
        rectHandle = 'se'
        drawActiveRectPreview(); updateSFDisplay()
        return
      }
      if (tool === 'poly') {
        const pt = s2i(pos.x, pos.y)
        if (activePoly && activePoly.closed) {
          const vIdx = hitPolyVertex(pos.x, pos.y)
          if (vIdx !== null) { polyDragMode = 'vertex'; polyVertexIdx = vIdx; return }
          if (pointInPolygon(pt, activePoly.points)) {
            polyDragMode = 'move'; polyMoveStart = pt; polyMoveOrig = activePoly.points.map(p => ({...p})); return
          }
          bakePolygon()
          return
        }
        if (activePoly && !activePoly.closed) {
          if (activePoly.points.length >= 3) {
            const first = activePoly.points[0]
            const sx = first.x * activePage.zoom + activePage.pan.x
            const sy = first.y * activePage.zoom + activePage.pan.y
            if (Math.hypot(pos.x - sx, pos.y - sy) < 20) {  // slightly larger tap target for touch
              activePoly.closed = true
              drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(true)
              return
            }
          }
          activePoly.points.push(pt)
          drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(true)
          return
        }
        activePoly = {points: [pt], closed: false}
        drawActivePolyPreview(); updateUnsaved(true)
        return
      }
      if (tool === 'lf') {
        const pt = s2i(pos.x, pos.y)
        if (activeLFLine && activeLFLine.finished) {
          const vIdx = hitLFVertex(pos.x, pos.y)
          if (vIdx !== null) { lfDragMode = 'vertex'; lfVertexIdx = vIdx; return }
          if (hitLFLineBody(pos.x, pos.y)) {
            lfDragMode = 'move'; lfMoveStart = pt; lfMoveOrig = activeLFLine.points.map(p => ({...p})); return
          }
          commitLFLine()
          return
        }
        if (activeLFLine && !activeLFLine.finished) {
          if (activeLFLine.points.length >= 2) {
            const last = activeLFLine.points[activeLFLine.points.length - 1]
            const sx = last.x * activePage.zoom + activePage.pan.x
            const sy = last.y * activePage.zoom + activePage.pan.y
            if (Math.hypot(pos.x - sx, pos.y - sy) < 20) {  // slightly larger tap target for touch
              activeLFLine.finished = true
              drawActiveLFPreview(); updateUnsaved(true)
              return
            }
          }
          activeLFLine.points.push(pt)
          drawActiveLFPreview(); updateUnsaved(true)
          return
        }
        const committedIdx = hitCommittedLFLine(pos.x, pos.y)
        if (committedIdx !== -1) {
          const [line] = liveLFLines.splice(committedIdx, 1)
          activeLFLine = { points: line.points.map(p => ({ ...p })), finished: true }
          pickColor(line.color)
          drawActiveLFPreview(); drawMarkersLayer(); updateUnsaved(true)
          return
        }
        activeLFLine = {points: [pt], finished: false}
        drawActiveLFPreview(); updateUnsaved(true)
        return
      }
      if (tool === 'count') {
        const hit = liveCountMarkers.findIndex(m => {
          const sx = m.x * activePage.zoom + activePage.pan.x
          const sy = m.y * activePage.zoom + activePage.pan.y
          return Math.hypot(pos.x - sx, pos.y - sy) < 24  // slightly larger tap target for touch
        })
        if (hit !== -1) {
          liveCountMarkers.splice(hit, 1)
          liveCountMarkers.forEach((m, i) => m.num = i + 1)
          drawMarkersLayer(); updateUnsaved(true); return
        }
        placeCountMarker(pos.x, pos.y); touchJustPlacedMarker = true; return
      }
      if (tool === 'text') {
        // See onDown — a click outside the currently-open editor commits it
        // instead of also starting a new box under the same tap.
        if (textEditId != null) { commitTextLabel(); return }
        const handleHit = hitTextBoxHandle(pos.x, pos.y, 20) // bigger touch target
        if (handleHit?.handle === 'rotate') {
          textRotateBoxId = handleHit.box.id
          return
        }
        if (handleHit) {
          textResizeBoxId = handleHit.box.id
          textResizeOrig = {minX: handleHit.box.minX, minY: handleHit.box.minY, maxX: handleHit.box.maxX, maxY: handleHit.box.maxY, fontSize: handleHit.box.fontSize, rotation: handleHit.box.rotation || 0}
          textResizeFixed = textResizeAnchor(handleHit.box, handleHit.handle)
          return
        }
        const hit = hitTextBox(pos.x, pos.y)
        if (hit) {
          textDragBoxId = hit.id
          textDragMoved = false
          textDragStart = s2i(pos.x, pos.y)
          textDragOrig = {minX: hit.minX, minY: hit.minY, maxX: hit.maxX, maxY: hit.maxY}
          textDownScreenPos = {x: pos.x, y: pos.y}
          // Touch has no hover, so there's no Delete-key equivalent — a
          // held-still press on the box does the same job instead. Guarded
          // against firing on what turns out to be a drag (onTouchMove
          // cancels it) or an ordinary tap (onTouchEnd cancels it too), so
          // it only ever fires for a genuine press-and-hold.
          const boxId = hit.id
          if (textLongPressTimer) clearTimeout(textLongPressTimer)
          textLongPressTimer = setTimeout(() => {
            textLongPressTimer = null
            if (textDragBoxId !== boxId || textDragMoved) return
            textDragBoxId = null; textDragStart = null; textDragOrig = null; textDownScreenPos = null
            if (confirm('Delete this text box?')) deleteTextBox(boxId)
          }, 600)
          return
        }
        const pt = s2i(pos.x, pos.y)
        creatingTextBox = {minX: pt.x, minY: pt.y, maxX: pt.x, maxY: pt.y}
        textCreateFixed = pt
        drawActiveTextBoxPreview()
        return
      }
      touchPainting = true; lastTouchPt = null
      undoStack.push({
        hl:  liveHlCtx.getImageData(0, 0, liveHlCanvas.width, liveHlCanvas.height),
        pen: livePenCtx.getImageData(0, 0, livePenCanvas.width, livePenCanvas.height),
        cnt: [...liveCountMarkers],
        lf:  snapshotLFLines(),
        txt: [...liveTextLabels],
      })
      if (undoStack.length > MAX_UNDO) undoStack.shift()
      const pt = s2i(pos.x, pos.y)
      doPaint(pt.x, pt.y, null); lastTouchPt = pt
    }

    function onTouchMove(e) {
      e.preventDefault(); if (!activePage) return
      const stylusTouch = findStylusTouch(e.touches)
      if (e.touches.length === 2 && !stylusTouch && pinchLastDist) {
        const r = drawEl.getBoundingClientRect()
        const t0 = e.touches[0], t1 = e.touches[1]
        const mx = ((t0.clientX + t1.clientX) / 2) - r.left
        const my = ((t0.clientY + t1.clientY) / 2) - r.top
        const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY)
        // Two-finger pan (midpoint translation) and pinch-zoom (anchored at
        // the new midpoint), applied incrementally frame-to-frame — this
        // composes correctly through zoomAtScreenPoint/panByScreenDelta
        // whether they're driving activePage directly or OSD's viewport.
        panByScreenDelta(mx - pinchLastMid.x, my - pinchLastMid.y)
        const rawF = dist / pinchLastDist
        const clampedZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, activePage.zoom * rawF))
        zoomAtScreenPoint(clampedZoom / activePage.zoom, mx, my)
        pinchLastDist = dist
        pinchLastMid = {x: mx, y: my}
        return
      }
      if (tool === 'rect' && rectHandle) {
        const pos = getTouchPos(e)
        trackEdgePan(pos, false)
        const pt = s2iSnapped(pos.x, pos.y)
        if (rectHandle === 'move') {
          const dx = pt.x - rectMoveStart.x, dy = pt.y - rectMoveStart.y
          activeRect.minX = rectMoveOrig.minX + dx; activeRect.maxX = rectMoveOrig.maxX + dx
          activeRect.minY = rectMoveOrig.minY + dy; activeRect.maxY = rectMoveOrig.maxY + dy
        } else {
          if (e.shiftKey) {
            // Same square-constraint idea as snapToAngle's 45/90 snap for
            // poly/LF — drag from the fixed opposite corner, but clamp the
            // dragged corner's distance on the shorter axis to match the
            // longer one, keeping each axis's own sign so the square grows
            // toward wherever the pointer actually is.
            const dx = pt.x - rectFixed.x, dy = pt.y - rectFixed.y
            const side = Math.max(Math.abs(dx), Math.abs(dy))
            const ex = rectFixed.x + (dx < 0 ? -side : side)
            const ey = rectFixed.y + (dy < 0 ? -side : side)
            activeRect.minX = Math.min(rectFixed.x, ex); activeRect.maxX = Math.max(rectFixed.x, ex)
            activeRect.minY = Math.min(rectFixed.y, ey); activeRect.maxY = Math.max(rectFixed.y, ey)
          } else {
            activeRect.minX = Math.min(rectFixed.x, pt.x); activeRect.maxX = Math.max(rectFixed.x, pt.x)
            activeRect.minY = Math.min(rectFixed.y, pt.y); activeRect.maxY = Math.max(rectFixed.y, pt.y)
          }
        }
        drawActiveRectPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'poly' && polyDragMode) {
        const pos = getTouchPos(e)
        trackEdgePan(pos, false)
        const pt = s2i(pos.x, pos.y)
        if (polyDragMode === 'move') {
          const dx = pt.x - polyMoveStart.x, dy = pt.y - polyMoveStart.y
          activePoly.points = polyMoveOrig.map(p => ({x: p.x + dx, y: p.y + dy}))
        } else {
          activePoly.points[polyVertexIdx] = pt
        }
        drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'lf' && lfDragMode) {
        const pos = getTouchPos(e)
        trackEdgePan(pos, false)
        const pt = s2i(pos.x, pos.y)
        if (lfDragMode === 'move') {
          const dx = pt.x - lfMoveStart.x, dy = pt.y - lfMoveStart.y
          activeLFLine.points = lfMoveOrig.map(p => ({x: p.x + dx, y: p.y + dy}))
        } else {
          activeLFLine.points[lfVertexIdx] = pt
        }
        drawActiveLFPreview(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (tool === 'text' && creatingTextBox) {
        const pos = getTouchPos(e)
        trackEdgePan(pos, false)
        const pt = s2i(pos.x, pos.y)
        creatingTextBox.minX = Math.min(textCreateFixed.x, pt.x); creatingTextBox.maxX = Math.max(textCreateFixed.x, pt.x)
        creatingTextBox.minY = Math.min(textCreateFixed.y, pt.y); creatingTextBox.maxY = Math.max(textCreateFixed.y, pt.y)
        drawActiveTextBoxPreview()
        return
      }
      if (tool === 'text' && textRotateBoxId) {
        const pos = getTouchPos(e)
        trackEdgePan(pos, false)
        if (liveTextLabels.some(t => t.id === textRotateBoxId)) {
          rotateTextBox(textRotateBoxId, pos.x, pos.y, false)
          drawMarkersLayer()
        }
        return
      }
      if (tool === 'text' && textResizeBoxId) {
        const pos = getTouchPos(e)
        trackEdgePan(pos, false)
        if (liveTextLabels.some(t => t.id === textResizeBoxId)) {
          const pt = s2i(pos.x, pos.y)
          resizeTextBox(textResizeBoxId, textResizeOrig, textResizeFixed, pt)
          drawMarkersLayer()
        }
        return
      }
      if (tool === 'text' && textDragBoxId) {
        const pos = getTouchPos(e)
        trackEdgePan(pos, false)
        if (liveTextLabels.some(t => t.id === textDragBoxId)) {
          if (!textDragMoved && Math.hypot(pos.x - textDownScreenPos.x, pos.y - textDownScreenPos.y) > 8) {
            textDragMoved = true
            // A real drag, not a held-still press — the long-press delete
            // below isn't what this touch is doing.
            if (textLongPressTimer) { clearTimeout(textLongPressTimer); textLongPressTimer = null }
          }
          if (textDragMoved) {
            const pt = s2i(pos.x, pos.y)
            moveTextBox(textDragBoxId, textDragOrig, pt.x - textDragStart.x, pt.y - textDragStart.y)
            drawMarkersLayer()
          }
        }
        return
      }
      if (!touchPainting) return
      const pos = getTouchPos(e)
      trackEdgePan(pos, false) // only actually pans for 'erase' — edgePanEligible() gates it
      const pt = s2i(pos.x, pos.y)
      doPaint(pt.x, pt.y, lastTouchPt); lastTouchPt = pt
    }

    function onTouchEnd(e) {
      e.preventDefault()
      // Classify the just-lifted stylus touch as a "tap" (short + nearly
      // stationary) or a real stroke, for the double-tap check in
      // onTouchStart to compare the NEXT stylus touch against.
      const endedStylus = stylusTapStartPos ? findStylusTouch(e.changedTouches) : null
      if (endedStylus) {
        const r = drawEl.getBoundingClientRect()
        const endPos = {x: endedStylus.clientX - r.left, y: endedStylus.clientY - r.top}
        const wasTap = (Date.now() - stylusTapStartTime) < PENCIL_TAP_MAX_MS &&
          Math.hypot(endPos.x - stylusTapStartPos.x, endPos.y - stylusTapStartPos.y) < PENCIL_TAP_MAX_PX
        if (wasTap) { lastStylusTapEndTime = Date.now(); lastStylusTapEndPos = endPos }
        else { lastStylusTapEndTime = 0; lastStylusTapEndPos = null }
        stylusTapStartTime = 0; stylusTapStartPos = null
      }
      // clipLiveHLAgainstSessions is destructive (it erases wherever this
      // live session overlaps another one's already-painted area) — fine to
      // re-run after a real paint stroke just added new pixels, but running
      // it again against UNCHANGED content on every touch lift (this used to
      // fire unconditionally here, unlike the desktop mouse path's onUp,
      // which already gated the equivalent block on isPainting) very slowly
      // erodes any session whose highlighted area touches another one's:
      // their shared edge is never perfectly crisp (brush/fill
      // anti-aliasing), so each redundant clip punches out a little more of
      // that soft boundary than the last, and the SF keeps drifting down —
      // with no new markup at all — on every zoom, pan, or stray tap.
      const wasPainting = touchPainting
      touchPainting = false; lastTouchPt = null
      pinchLastDist = 0; pinchLastMid = null
      rectHandle = null
      polyDragMode = null; polyVertexIdx = null
      lfDragMode = null; lfVertexIdx = null
      if (creatingTextBox) finalizeTextBoxCreation()
      if (textRotateBoxId) {
        updateUnsaved(checkHasLiveContent())
        textRotateBoxId = null
      }
      if (textResizeBoxId) {
        updateUnsaved(checkHasLiveContent())
        textResizeBoxId = null; textResizeFixed = null; textResizeOrig = null
      }
      if (textDragBoxId) {
        // The finger lifted before the long-press fired — this is an
        // ordinary tap (or a drag that already applied live in
        // onTouchMove), not a delete.
        if (textLongPressTimer) { clearTimeout(textLongPressTimer); textLongPressTimer = null }
        const box = liveTextLabels.find(t => t.id === textDragBoxId)
        if (box && !textDragMoved) openTextEditor(box, false)
        else if (box) updateUnsaved(checkHasLiveContent())
        textDragBoxId = null; textDragMoved = false; textDragStart = null; textDragOrig = null
      }
      stopEdgePan()
      if (wasPainting) {
        cancelAnimationFrame(rafId); rafId = 0
        clipLiveHLAgainstSessions()
        redrawAll(); updateSF()
        if (checkHasLiveContent()) updateUnsaved(true)
      }
    }

    function onGesturePrevent(e) { e.preventDefault() }

    // ── CALIBRATION ───────────────────────────────────────────────────────────
    function startCalib() {
      if (!activePage) { alert('Add a page first.'); return }
      calibrating = true; calibPt1 = null
      if (calibBtnRef.current) calibBtnRef.current.classList.add('active')
      if (calibStatusRef.current) { calibStatusRef.current.style.display = 'block'; calibStatusRef.current.textContent = 'Click point 1 on the plan...' }
    }

    function cancelCalib() {
      calibrating = false; calibPt1 = null
      if (calibBtnRef.current) calibBtnRef.current.classList.remove('active')
      if (calibStatusRef.current) calibStatusRef.current.style.display = 'none'
      drawCtx.clearRect(0, 0, cW, cH)
    }

    function drawCalibLine() {
      drawCtx.clearRect(0, 0, cW, cH)
      if (!calibPt1 || !calibMousePos) return
      const z = activePage.zoom, p = activePage.pan
      const sx1 = calibPt1.x * z + p.x, sy1 = calibPt1.y * z + p.y
      drawCtx.save()
      drawCtx.strokeStyle = '#f97316'; drawCtx.lineWidth = 2; drawCtx.setLineDash([6, 4])
      drawCtx.beginPath(); drawCtx.moveTo(sx1, sy1); drawCtx.lineTo(calibMousePos.x, calibMousePos.y); drawCtx.stroke()
      drawCtx.setLineDash([]); drawCtx.fillStyle = '#f97316'
      drawCtx.beginPath(); drawCtx.arc(sx1, sy1, 5, 0, Math.PI * 2); drawCtx.fill()
      drawCtx.restore()
    }

    function handleCalibClick(sx, sy, shiftKey = false) {
      let pt = s2i(sx, sy)
      if (!calibPt1) { calibPt1 = pt; if (calibStatusRef.current) calibStatusRef.current.textContent = 'Click point 2 on the plan...'; return }
      if (shiftKey) pt = snapToAngle(calibPt1, pt)
      const dx = pt.x - calibPt1.x, dy = pt.y - calibPt1.y
      const px = Math.sqrt(dx * dx + dy * dy)
      const ans = prompt('Enter the real distance between those 2 points in feet:', '')
      if (!ans || isNaN(parseFloat(ans))) { cancelCalib(); return }
      activePage.ppf = px / parseFloat(ans)
      activePage.calibrated = true
      saveScaleToDb({ ppf: activePage.ppf, scale: activePage.scale, calibrated: true, ppi: activePage.ppi })
      if (calibInfoRef.current) { calibInfoRef.current.style.display = 'inline'; calibInfoRef.current.textContent = 'Calibrated: ' + activePage.ppf.toFixed(1) + ' px/ft' }
      cancelCalib(); updateSF()
    }

    // ── SF ────────────────────────────────────────────────────────────────────
    function countPx(cvs) {
      if (!activePage) return 0
      const img = activePage.image
      if (!img || img.width === 0 || img.height === 0) return 0
      const tmp = document.createElement('canvas')
      tmp.width = img.width; tmp.height = img.height
      const tmpCtx = tmp.getContext('2d')
      if (!tmpCtx) return 0
      if (cvs && cvs.width > 0 && cvs.height > 0) tmpCtx.drawImage(cvs, 0, 0)
      const d = tmpCtx.getImageData(0, 0, tmp.width, tmp.height).data
      let c = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 10) c++
      return c
    }

    function toSF(px) { return activePage ? px / (activePage.ppf * activePage.ppf) : 0 }

    // SF of the active (not-yet-baked) rectangle, if any — analytical, no scan.
    function activeRectSF() {
      if (!activeRect) return 0
      const px = Math.max(0, activeRect.maxX - activeRect.minX) * Math.max(0, activeRect.maxY - activeRect.minY)
      return toSF(px)
    }

    // SF of the active (not-yet-baked) polygon, if any — shoelace formula,
    // no pixel scan needed. Only meaningful once closed with 3+ points.
    function activePolySF() {
      if (!activePoly || !activePoly.closed || activePoly.points.length < 3) return 0
      return toSF(polygonAreaPx(activePoly.points))
    }

    // Header/sidebar stat labels follow the page's own Sheet Settings unit —
    // called once whenever activePage (and so its unitOfMeasure) changes,
    // not on every stat recompute, since the label itself doesn't change
    // between saves the way the numbers do.
    function applyUnitLabels() {
      const uom = activePage?.unitOfMeasure || 'SF'
      const suffix = uom === 'LF' ? 'LF' : uom === 'each' ? 'EA' : 'SF'
      if (hdrSessionLblRef.current) hdrSessionLblRef.current.textContent = `Session ${suffix}`
      if (hdrTotalLblRef.current)   hdrTotalLblRef.current.textContent   = `Total ${suffix}`
      if (sbUnitSuffixRef.current)  sbUnitSuffixRef.current.textContent  = suffix
    }

    // Which field on a saved session is "the" progress number for this
    // page — mirrors ScopeDetail.jsx's own sessionValue() (per-scope) so a
    // page's stats read from whichever field its Sheet Settings UOM points
    // at, not always sf.
    function sessionUnitValue(s, uom) {
      if (uom === 'LF') return parseFloat(s.lf) || 0
      if (uom === 'each') return s.count_data?.length ?? s.count_data?.markers?.length ?? 0
      return s.sf || 0
    }

    function updateSF() {
      if (!activePage) { if (hdrSessionRef.current) hdrSessionRef.current.textContent = '0'; if (hdrTotalRef.current) hdrTotalRef.current.textContent = '0'; return }
      cachedLivePx = countPx(liveHlCanvas)
      const today = new Date().toLocaleDateString('en-CA')
      const liveSFVal = toSF(cachedLivePx)
      const uom = activePage.unitOfMeasure || 'SF'
      // Only SF has a meaningful "currently being dragged" live value
      // (Rectangle/Polygon, handled per-frame in updateSFDisplay below) —
      // LF lines finish on click and Count markers land immediately, so
      // liveLFLines/liveCountMarkers already hold everything unsaved.
      cachedLiveUnitVal = uom === 'LF' ? liveLFLines.reduce((a, l) => a + toLF(lineLengthPx(l.points)), 0)
        : uom === 'each' ? liveCountMarkers.length
        : liveSFVal
      // Daily total = today's sessions only + current unsaved live work (for daily progress bar)
      cachedTodaySF = activePage.sessions
        .filter(s => !s._hidden && !s._catHidden && s.date === today)
        .reduce((sum, s) => sum + sessionUnitValue(s, uom), 0)
        + cachedLiveUnitVal
      // Grand total = all non-hidden sessions + live (for header Total stat)
      // — when a category filter is active, this becomes that category's
      // subtotal instead of the whole page's, same as the canvas itself
      // only showing that category's markup (see applyCategoryFilterVisibility).
      cachedTotalSF = activePage.sessions
        .filter(s => !s._hidden && !s._catHidden)
        .reduce((sum, s) => sum + sessionUnitValue(s, uom), 0)
        + cachedLiveUnitVal
      updateSFDisplay()
    }

    // Fast display update — no ImageData reads, safe to call on scale changes
    // and on every rect-tool drag frame. An active (not-yet-baked) rectangle
    // is a perfect box, so its area is added analytically rather than via a
    // full countPx() rescan — cheap enough to run on every pointer move.
    // rectSF only applies to SF pages — Rectangle/Polygon area is
    // meaningless to an LF/Count-configured page, whose own live
    // contribution updateSF() above already folded into cachedTodaySF/
    // cachedTotalSF (those tools don't need this per-frame-cheap path the
    // way Rectangle's continuous drag does).
    function updateSFDisplay() {
      if (!activePage) return
      const uom = activePage.unitOfMeasure || 'SF'
      const rectSF   = uom === 'SF' ? (activeRectSF() + activePolySF()) : 0
      const liveVal  = uom === 'SF' ? Math.round(toSF(cachedLivePx) + rectSF) : Math.round(cachedLiveUnitVal)
      const totalVal = Math.round(cachedTotalSF + rectSF)
      const totalPct = totalBuildingSF > 0 ? Math.round(((cachedTotalSF + rectSF) / totalBuildingSF) * 100) : 0
      const barPct   = totalBuildingSF > 0 ? Math.min(((cachedTotalSF + rectSF) / totalBuildingSF) * 100, 100) : 0
      if (hdrSessionRef.current)      hdrSessionRef.current.textContent      = liveVal.toLocaleString()
      if (hdrTotalRef.current)        hdrTotalRef.current.textContent        = totalVal.toLocaleString()
      if (hdrPctRef.current)          hdrPctRef.current.textContent          = totalBuildingSF > 0 ? totalPct + '%' : '–'
      if (hdrProgressFillRef.current) hdrProgressFillRef.current.style.width = barPct + '%'
      updateProgressBar()
    }

    // ── TOOLS ─────────────────────────────────────────────────────────────────
    function setTool(t) {
      stopEdgePan()
      // Leaving the rect/poly tool (or switching to a different one while a
      // shape is still active) bakes it into the highlight layer so it isn't lost.
      if (tool === 'rect' && t !== 'rect' && activeRect) bakeActiveRect()
      if (tool === 'poly' && t !== 'poly' && activePoly) bakePolygon()
      if (tool === 'lf' && t !== 'lf' && activeLFLine) commitLFLine()
      // Same reasoning — a text edit box left open while switching tools
      // would lose whatever was typed instead of committing it. A stray
      // in-progress create-drag (never became a real box) or an in-flight
      // move just gets dropped — nothing to lose either way.
      if (tool === 'text' && t !== 'text') {
        commitTextLabel()
        if (creatingTextBox) { creatingTextBox = null; textCreateFixed = null; drawCtx.clearRect(0, 0, cW, cH) }
        if (textLongPressTimer) { clearTimeout(textLongPressTimer); textLongPressTimer = null }
        textDragBoxId = null; textDragMoved = false; textDragStart = null; textDragOrig = null
        textResizeBoxId = null; textResizeFixed = null; textResizeOrig = null
        textRotateBoxId = null
        hoveredTextBoxId = null
      }
      if (tool !== 'erase' && t !== 'erase' && t !== 'count') prevTool = t
      tool = t
      // Text's whole point per the request is that it defaults to black
      // every time it's selected, not just the first time.
      if (t === 'text') activeColor = '#000000'
      if (btnHlRef.current)    btnHlRef.current.className    = 'ct-tbtn' + (t === 'highlight' ? ' t-hl' : '')
      if (btnPenRef.current)   btnPenRef.current.className   = 'ct-tbtn' + (t === 'pen'       ? ' t-pen' : '')
      if (btnErRef.current)    btnErRef.current.className    = 'ct-tbtn' + (t === 'erase'     ? ' t-er' : '')
      if (btnCountRef.current) btnCountRef.current.className = 'ct-tbtn' + (t === 'count'     ? ' t-count' : '')
      if (btnRectRef.current)  btnRectRef.current.className  = 'ct-tbtn' + (t === 'rect'      ? ' t-rect' : '')
      if (btnPolyRef.current)  btnPolyRef.current.className  = 'ct-tbtn' + (t === 'poly'      ? ' t-poly' : '')
      if (btnLFRef.current)    btnLFRef.current.className    = 'ct-tbtn' + (t === 'lf'        ? ' t-lf' : '')
      if (btnTextRef.current)  btnTextRef.current.className  = 'ct-tbtn' + (t === 'text'      ? ' t-text' : '')
      if (t !== 'rect' && t !== 'poly' && t !== 'lf') drawCtx.clearRect(0, 0, cW, cH)
    }

    function updateBrush() {
      if (brushRangeRef.current) brushSize = parseInt(brushRangeRef.current.value)
      if (brushValRef.current) brushValRef.current.textContent = brushSize
    }

    function pickColor(hex) {
      activeColor = hex
      colorGridRef.current.querySelectorAll('.ct-cc').forEach(c => c.classList.remove('sel'))
      const match = colorGridRef.current.querySelector(`[data-c="${hex}"]`)
      if (match) match.classList.add('sel')
      if (tool === 'erase') setTool(prevTool)
      // Reflect the new color on an active (not-yet-baked) rectangle/polygon/
      // line right away, rather than waiting for the pointer to re-enter the canvas.
      if (activeRect) drawActiveRectPreview()
      if (activePoly) drawActivePolyPreview()
      if (activeLFLine) drawActiveLFPreview()
      // A text box currently open for editing recolors immediately too —
      // updates the live box (so it's already right whenever the editor
      // closes) and the <textarea> itself (so typed/selected text visibly
      // changes color right away instead of only after committing).
      if (textEditId != null) {
        liveTextLabels = liveTextLabels.map(t => t.id === textEditId ? {...t, color: hex} : t)
        if (textInputRef.current) textInputRef.current.style.color = hex
      }
    }

    // ── UNDO ─────────────────────────────────────────────────────────────────
    function undoLast() {
      // A rectangle/polygon still showing its move/resize handles hasn't
      // been baked into liveHlCanvas yet (see bakeActiveRect/bakePolygon) —
      // discard it first, same "picked the wrong tool, back to blank"
      // behavior Undo already gives Count/LF/Text below, rather than
      // falling through to undo whatever was already committed before it.
      if (activeRect) {
        activeRect = null; rectHandle = null
        drawActiveRectPreview()
        redrawAll(); updateSF(); updateUnsaved(checkHasLiveContent())
        return
      }
      if (activePoly) {
        activePoly = null; polyDragMode = null; polyVertexIdx = null
        drawActivePolyPreview()
        redrawAll(); updateSF(); updateUnsaved(checkHasLiveContent())
        return
      }
      // Count tool: pop last marker directly (count placement doesn't push to undoStack)
      if (tool === 'count' && liveCountMarkers.length > 0) {
        liveCountMarkers.pop()
        liveCountMarkers.forEach((m, i) => m.num = i + 1)
        drawMarkersLayer()
        updateUnsaved(checkHasLiveContent())
        return
      }
      // LF tool: pop last finished line directly (same reasoning — a
      // committed line isn't in the undo stack either, it's tracked data).
      if (tool === 'lf' && liveLFLines.length > 0) {
        liveLFLines.pop()
        drawMarkersLayer()
        updateUnsaved(checkHasLiveContent())
        return
      }
      // Text tool: same reasoning again — pop the last label (whether it
      // was just placed or just edited; a full per-edit history is more
      // than this needs).
      if (tool === 'text' && liveTextLabels.length > 0) {
        liveTextLabels.pop()
        drawMarkersLayer()
        updateUnsaved(checkHasLiveContent())
        return
      }
      if (!undoStack.length) return
      const snap = undoStack.pop()
      liveHlCtx.putImageData(snap.hl, 0, 0)
      livePenCtx.putImageData(snap.pen, 0, 0)
      if (snap.cnt) liveCountMarkers = snap.cnt
      // Erasing (below) can now remove an LF line mid-stroke since it's
      // vector data the pixel-based eraser never touched on its own —
      // restore it too, so undoing an erase stroke fully reverts it.
      if (snap.lf) liveLFLines = snap.lf
      if (snap.txt) liveTextLabels = snap.txt
      redrawAll(); updateSF()
      updateUnsaved(checkHasLiveContent())
    }

    // ── SESSIONS ─────────────────────────────────────────────────────────────
    function saveSession() {
      if (!activePage) { showToast('No floor plan loaded', true); return }
      if (activeRect) bakeActiveRect()
      if (activePoly) bakePolygon()
      if (activeLFLine) commitLFLine()
      ensureLive()

      const hd  = liveHlCtx.getImageData(0, 0, liveHlCanvas.width, liveHlCanvas.height).data
      const pd  = livePenCtx.getImageData(0, 0, livePenCanvas.width, livePenCanvas.height).data
      let hasHL = false; for (let i = 3; i < hd.length; i += 4) { if (hd[i] > 10) { hasHL = true; break } }
      let hasPen = false; for (let i = 3; i < pd.length; i += 4) { if (pd[i] > 10) { hasPen = true; break } }
      if (!hasHL && !hasPen && liveCountMarkers.length === 0 && liveLFLines.length === 0 && liveTextLabels.length === 0) {
        showToast('Nothing to save — paint first!', true); return
      }
      openSaveModal()
    }

    // Crew size × hours worked is the *default* Total Hours, live-recomputed
    // as either field is typed — but the field itself is editable, so a
    // supervisor can override it when the math doesn't fit reality (e.g. 8
    // crew for 8 hours, but one person left after 4). An explicit override
    // is what sessionManHours (Sheet Report) and Reports.jsx use in place of
    // crew x (hours - lunch) once one exists — it's the person asserting the
    // real total, not something to further adjust.
    function computeDefaultTotalHours(crewRaw, hoursRaw) {
      const crew = parseFloat(crewRaw)
      const hours = parseFloat(hoursRaw)
      if (!crew || !hours) return null
      return crew * hours
    }
    function formatTotalHours(n) {
      if (n == null || isNaN(n)) return ''
      return String(n % 1 === 0 ? n : n.toFixed(2))
    }
    // A typed Total Hours value only counts as an override if it actually
    // differs from the crew x hours default — otherwise it's just what
    // auto-fill already put there, and should keep tracking crew/hours edits
    // (and not be persisted as a separate total_hours value at all).
    function resolveTotalHours(crewRaw, hoursRaw, totalRaw) {
      const totalVal = totalRaw != null && totalRaw !== '' ? parseFloat(totalRaw) : null
      if (totalVal == null || isNaN(totalVal)) return null
      const defaultVal = computeDefaultTotalHours(crewRaw, hoursRaw)
      if (defaultVal != null && Math.abs(totalVal - defaultVal) < 0.001) return null
      return totalVal
    }
    function updateSaveTotalHours() {
      if (saveTotalHoursTouched) return
      if (saveTotalHoursRef.current) {
        saveTotalHoursRef.current.value = formatTotalHours(computeDefaultTotalHours(saveCrewRef.current?.value, saveHoursRef.current?.value))
      }
    }
    function updateEditTotalHours() {
      if (editTotalHoursTouched) return
      if (editTotalHoursRef.current) {
        editTotalHoursRef.current.value = formatTotalHours(computeDefaultTotalHours(editCrewRef.current?.value, editHoursRef.current?.value))
      }
    }
    function handleSaveTotalHoursInput() {
      saveTotalHoursTouched = !!saveTotalHoursRef.current?.value?.trim()
    }
    function handleEditTotalHoursInput() {
      editTotalHoursTouched = !!editTotalHoursRef.current?.value?.trim()
    }

    function openSaveModal() {
      const userName = userProfile?.full_name || user.email?.split('@')[0] || 'Session'
      if (saveNameRef.current)  saveNameRef.current.value  = userName
      if (saveDateRef.current)  saveDateRef.current.value  = getCurrentDate()
      if (saveCrewRef.current)  saveCrewRef.current.value  = ''
      if (saveHoursRef.current) saveHoursRef.current.value = ''
      saveTotalHoursTouched = false
      if (saveTotalHoursRef.current) saveTotalHoursRef.current.value = ''
      updateSaveTotalHours()
      // Default to whatever single category the canvas is currently
      // isolated to (if any) — the common case for a page with categories
      // is working through one at a time, so the save a session that just
      // got painted while isolated to "Cold Aisle" is almost always
      // itself Cold Aisle work.
      if (saveCategoryRef.current) {
        const [only] = activeCategoryFilter
        saveCategoryRef.current.value = (activeCategoryFilter.size === 1 && only !== UNCATEGORIZED) ? only : ''
      }
      savePendingPhotos = []
      renderSavePhotos()
      if (saveModalRef.current) saveModalRef.current.classList.add('open')
      setTimeout(() => saveNameRef.current?.focus(), 0)
    }

    function closeSaveModal() {
      if (saveModalRef.current) saveModalRef.current.classList.remove('open')
    }

    // ── PHOTOS (Save Session + edit modal thumbnail pickers) ───────────────────
    function makePhotoThumb(src, onRemove) {
      const wrap = document.createElement('div'); wrap.className = 'ct-modal-photo'
      const img = document.createElement('img'); img.src = src
      const rm  = document.createElement('button'); rm.type = 'button'; rm.className = 'rm'
      rm.textContent = '✕'; rm.title = 'Remove'
      rm.addEventListener('click', ev => { ev.stopPropagation(); onRemove() })
      wrap.append(img, rm)
      return wrap
    }

    function renderSavePhotos() {
      const container = savePhotosRef.current
      if (!container) return
      container.innerHTML = ''
      savePendingPhotos.forEach((file, i) => {
        container.appendChild(makePhotoThumb(URL.createObjectURL(file), () => {
          savePendingPhotos.splice(i, 1); renderSavePhotos()
        }))
      })
    }

    function handleSavePhotoPick(e) {
      const files = Array.from(e.target.files || [])
      savePendingPhotos.push(...files)
      e.target.value = ''
      renderSavePhotos()
    }

    function renderEditPhotos() {
      const container = editPhotosRef.current
      if (!container) return
      container.innerHTML = ''
      // editKeptPhotoUrls holds bare Storage paths (floor-plans is
      // private) — each thumb starts blank and fills itself in once its
      // signed URL resolves, same pattern as the session card thumbnails.
      editKeptPhotoUrls.forEach((storedPath, i) => {
        const thumbEl = makePhotoThumb('', () => {
          editKeptPhotoUrls.splice(i, 1); renderEditPhotos()
        })
        container.appendChild(thumbEl)
        resolveStorageUrl(storedPath).then(signed => {
          if (signed) { const img = thumbEl.querySelector('img'); if (img) img.src = signed }
        })
      })
      editPendingPhotos.forEach((file, i) => {
        container.appendChild(makePhotoThumb(URL.createObjectURL(file), () => {
          editPendingPhotos.splice(i, 1); renderEditPhotos()
        }))
      })
    }

    function handleEditPhotoPick(e) {
      const files = Array.from(e.target.files || [])
      editPendingPhotos.push(...files)
      e.target.value = ''
      renderEditPhotos()
    }

    async function confirmSaveSession() {
      // Free-plan session cap is per JOB, summed across every scope/page
      // under it — not something already tracked locally (activePage.
      // sessions is just this one page's), so this is a fresh count each
      // time, best-effort: a failure here (e.g. no connection) never blocks
      // a genuine save, it just skips the check. orgIsUnlimited is checked
      // first so an unlimited company skips the count query entirely.
      const org = { plan: jobPlan, unlimited_until: orgUnlimitedUntil }
      if (jobId && !orgIsUnlimited(org) && limitsForPlan(jobPlan)) {
        try {
          const { data: scopeRows } = await supabase.from('projects').select('id').eq('job_id', jobId)
          const scopeIds = (scopeRows || []).map(s => s.id)
          let sessionCount = 0
          if (scopeIds.length > 0) {
            const { data: pageRows } = await supabase.from('pages').select('id').in('project_id', scopeIds)
            const pageIds = (pageRows || []).map(p => p.id)
            if (pageIds.length > 0) {
              const { count } = await supabase.from('sessions').select('id', { count: 'exact', head: true }).in('page_id', pageIds)
              sessionCount = count || 0
            }
          }
          const msg = limitError(org, 'maxSessionsPerJob', sessionCount)
          if (msg) { showToast(msg, true); return }
        } catch (err) {
          console.warn('[Canvas] Could not check session plan limit — allowing save:', err)
        }
      }
      const userName = userProfile?.full_name || user.email?.split('@')[0] || 'Session'
      const nameRaw = saveNameRef.current?.value?.trim()
      const sessionName = nameRaw || userName
      const crewRaw  = saveCrewRef.current?.value
      const hoursRaw = saveHoursRef.current?.value
      const totalRaw = saveTotalHoursRef.current?.value
      const crewSize    = crewRaw  ? parseInt(crewRaw, 10)   : null
      const hoursWorked = hoursRaw ? parseFloat(hoursRaw)    : null
      const totalHours  = resolveTotalHours(crewRaw, hoursRaw, totalRaw)
      const tagId = saveCategoryRef.current?.value || null
      closeSaveModal()

      const sf   = toSF(countPx(liveHlCanvas))
      const countTotal = liveCountMarkers.length
      const lfTotal = liveLFLines.reduce((a, l) => a + toLF(lineLengthPx(l.points)), 0)
      const date = saveDateRef.current?.value || getCurrentDate()
      const time = new Date().toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})

      // Snapshot live canvases
      const snapHL  = document.createElement('canvas')
      snapHL.width  = liveHlCanvas.width;  snapHL.height = liveHlCanvas.height
      const snapHLCtx = snapHL.getContext('2d')
      if (snapHLCtx && snapHL.width > 0) snapHLCtx.drawImage(liveHlCanvas, 0, 0)

      const snapPen = document.createElement('canvas')
      snapPen.width  = livePenCanvas.width; snapPen.height = livePenCanvas.height
      const snapPenCtx = snapPen.getContext('2d')
      if (snapPenCtx && snapPen.width > 0) snapPenCtx.drawImage(livePenCanvas, 0, 0)

      const snapCount = [...liveCountMarkers]
      const snapLFLines = liveLFLines.map(l => ({...l, points: l.points.map(p => ({...p}))}))
      const snapText = liveTextLabels.map(t => ({...t}))

      const session = {
        id: sessionCounter++, name: sessionName,
        color: activeColor,
        userColor: userProfile?.avatar_color || activeColor,
        userName: userProfile?.full_name || user.email?.split('@')[0] || 'User',
        sf, count: countTotal, lf: lfTotal, date, time,
        hlCanvas: snapHL, penCanvas: snapPen,
        countMarkers: snapCount,
        lfLines: snapLFLines,
        textLabels: snapText,
        crewSize, hoursWorked, totalHours, tagId,
        // Matches whatever the canvas is currently isolated to, same as any
        // other session — a filter active when this one's about to appear
        // shouldn't suddenly reveal it just because it's brand new (see
        // applyCategoryFilterVisibility, which every other session's
        // _catHidden already goes through).
        _catHidden: activeCategoryFilter.size > 0 && !activeCategoryFilter.has(tagId || UNCATEGORIZED),
        pageId: activePage.id, pageName: activePage.name,
        photos: [],
        _pendingPhotoFiles: savePendingPhotos,
      }
      savePendingPhotos = []
      activePage.sessions.push(session)
      invalidateSessions()

      // Clear live canvas after snapshot — saved session visible via sessions cache
      liveHlCtx.clearRect(0, 0, liveHlCanvas.width, liveHlCanvas.height)
      livePenCtx.clearRect(0, 0, livePenCanvas.width, livePenCanvas.height)
      liveCountMarkers = []
      liveLFLines = []
      liveTextLabels = []
      undoStack = []
      if (hdrSessionRef.current) hdrSessionRef.current.textContent = '0'

      // Clear draft from localStorage
      try { localStorage.removeItem(`draft_${pageId}`) } catch {}
      updateUnsaved(false)

      redrawAll(); renderSessions(); updateSF(); saveDayToHistory()

      // Persist to Supabase
      const saved = await saveSessionToSupabase(session)
      if (saved) { showToast('Session saved!'); renderSessions() }
    }

    // Cheap re-encoding of an already-rasterized Blob into a data: URL, via
    // FileReader rather than canvas.toDataURL() — used as the last-resort
    // fallback when Storage upload fails, so that path doesn't re-rasterize
    // the same large canvas a second time on top of the toBlob() already
    // done to get this blob in the first place.
    function blobToDataURL(blob) {
      if (!blob) return Promise.resolve(null)
      return new Promise(resolve => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => resolve(null)
        reader.readAsDataURL(blob)
      })
    }

    // Uploads a session canvas to Storage instead of inlining it as base64 in
    // the DB row — large base64 highlight_data/pen_data has been silently
    // failing to decode as an <img> on iPad Safari. Falls back to a data URL
    // if the upload fails, so markup is never lost even when offline/erroring.
    // Accepts an already-encoded blob to reuse (the offline queue needs its
    // own blob regardless, so callers preparing for that don't need to
    // encode the same large canvas to PNG twice — a real cost on iPad,
    // where multiple full-size session canvases already push memory close
    // to the ceiling that's crashed this app before).
    // Returns the bare Storage path, not a public URL — floor-plans is a
    // private bucket now (see supabase-migration-org-scoping-stage4-storage.sql),
    // so callers store this path and resolve it to a fresh signed URL
    // (resolveStorageUrl) only when it's actually about to be displayed.
    async function uploadCanvasToStorage(canvas, storageKey, type, precomputedBlob) {
      if (!canvas || canvas.width === 0) return null
      try {
        const blob = precomputedBlob || await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
        if (!blob) return null
        const path = `${dbProjectId}/sessions/${pageId}/${storageKey}_${type}.png`
        const { error } = await supabase.storage
          .from('floor-plans')
          .upload(path, blob, { upsert: true, contentType: 'image/png' })
        if (error) { console.warn('[Canvas] Session canvas upload failed:', error); return null }
        return path
      } catch (e) {
        console.warn('[Canvas] Session canvas upload failed:', e)
        return null
      }
    }

    // Uploads completion photos (plain Files from a file input, not canvas
    // snapshots) to the same floor-plans bucket/session folder as the
    // hl/pen canvases. Returns both the URLs that made it up AND the Files
    // that didn't — a failed individual photo used to just silently vanish
    // here (dropped, with nothing to show it ever existed) rather than
    // failing the whole session save, which is exactly what happened with
    // no signal in the field: the session/markup save could still succeed
    // (small payload) while a multi-MB photo upload failed on the same
    // flaky connection, and there was no path back to retry just that
    // photo. Callers now queue `failed` for offline sync instead.
    async function uploadPhotosToStorage(files, storageKey) {
      if (!files || files.length === 0) return { urls: [], failed: [] }
      const results = await Promise.all(files.map(async (file, i) => {
        try {
          const ext = (file.type && file.type.split('/')[1]) || 'jpg'
          const path = `${dbProjectId}/sessions/${pageId}/${storageKey}_photo${i}.${ext}`
          const { error } = await supabase.storage
            .from('floor-plans')
            .upload(path, file, { upsert: true, contentType: file.type || 'image/jpeg' })
          if (error) { console.warn('[Canvas] Photo upload failed:', error); return { file, ok: false } }
          return { url: path, ok: true }
        } catch (e) {
          console.warn('[Canvas] Photo upload failed:', e)
          return { file, ok: false }
        }
      }))
      return {
        urls: results.filter(r => r.ok).map(r => r.url),
        failed: results.filter(r => !r.ok).map(r => r.file),
      }
    }
    // Queues photos that failed to upload (see uploadPhotosToStorage above)
    // as a lightweight "add these photos" op reusing the 'update' op kind
    // with empty fields — syncOneOp always sends `photos` on an update, so
    // an empty fields object still produces a correct partial update that
    // only touches the photos column, merging with whatever's already there.
    async function queueFailedPhotos(session, failed, existingPhotoUrls) {
      if (!failed.length || !session.supabaseId) return
      try {
        await enqueueSessionOp({
          kind: 'update', pageId, projectId: dbProjectId, userId: user.id,
          storageKey: `${session.supabaseId}_${Date.now()}`, supabaseId: session.supabaseId,
          localSessionId: session.id, hlBlob: null, penBlob: null,
          newPhotoBlobs: failed, keptPhotoUrls: existingPhotoUrls,
          fields: {},
        })
        session._offlinePending = true
        updatePendingSyncBadge()
        showToast(failed.length === 1 ? '1 photo saved on this device — will upload automatically' : `${failed.length} photos saved on this device — will upload automatically`)
      } catch (e) {
        console.error('[Canvas] Failed to queue photos for offline sync:', e)
      }
    }

    // ── OFFLINE SYNC ─────────────────────────────────────────────────────────
    // Reattaches a synced op's real supabaseId/photos to whatever in-memory
    // session it came from (matched by the local session.id stamped on the
    // op when it was queued) — the queue itself only knows blobs/fields, it
    // has no reference to this page's live session objects.
    function applySyncedOp(op, result) {
      const sess = activePage?.sessions.find(s => s.id === op.localSessionId)
      if (!sess) return
      if (result.supabaseId) sess.supabaseId = result.supabaseId
      sess.photos = result.photos
      delete sess._offlinePending
      renderSessions()
    }

    async function updatePendingSyncBadge() {
      let count = 0
      try { count = (await getPendingOps()).length } catch {}
      if (offlineBadgeRef.current) offlineBadgeRef.current.style.display = count > 0 ? 'flex' : 'none'
      if (offlineBadgeTextRef.current) {
        offlineBadgeTextRef.current.textContent = count === 1 ? '1 item pending sync' : `${count} items pending sync`
      }
    }

    async function runOfflineSync() {
      try {
        const { synced } = await syncPendingOps(applySyncedOp)
        if (synced > 0) showToast(synced === 1 ? '1 saved item synced' : `${synced} saved items synced`)
      } catch (e) {
        console.warn('[Canvas] Offline sync pass failed:', e)
      } finally {
        updatePendingSyncBadge()
      }
    }

    async function saveSessionToSupabase(session) {
      const storageKey = Date.now()
      // Computed up front (no network involved) so they're ready to hand
      // straight to the offline queue if the upload/insert below fails for
      // connectivity reasons, instead of needing to be recomputed — and so
      // uploadCanvasToStorage can reuse them instead of re-encoding the same
      // large canvas to PNG a second time (a real cost on iPad, where
      // multiple full-size session canvases already push memory close to a
      // ceiling that's crashed this app before).
      const hlBlob = session.hlCanvas ? await new Promise(r => session.hlCanvas.toBlob(r, 'image/png')) : null
      const penBlob = session.penCanvas ? await new Promise(r => session.penCanvas.toBlob(r, 'image/png')) : null
      const fields = {
        name: session.name, color: session.color, sf: session.sf, work_date: session.date,
        count_data: session.countMarkers?.length > 0
          ? { w: activePage.image.width, h: activePage.image.height, markers: session.countMarkers }
          : null,
        crew_size: session.crewSize ?? null,
        hours_worked: session.hoursWorked ?? null,
        total_hours: session.totalHours ?? null,
        lf: session.lf || null,
        lf_data: session.lfLines?.length > 0
          ? { w: activePage.image.width, h: activePage.image.height, lines: session.lfLines }
          : null,
        text_data: session.textLabels?.length > 0
          ? { w: activePage.image.width, h: activePage.image.height, labels: session.textLabels }
          : null,
        tag_id: session.tagId || null,
      }
      try {
        const [highlight_data, pen_data, photoResult] = await Promise.all([
          uploadCanvasToStorage(session.hlCanvas, storageKey, 'hl', hlBlob).then(url => url || blobToDataURL(hlBlob)),
          session.penCanvas
            ? uploadCanvasToStorage(session.penCanvas, storageKey, 'pen', penBlob).then(url => url || blobToDataURL(penBlob))
            : null,
          uploadPhotosToStorage(session._pendingPhotoFiles, storageKey),
        ])
        const photos = photoResult.urls
        session.photos = photos
        const insertPayload = {
          page_id:        pageId,
          project_id:     dbProjectId,
          user_id:        user.id,
          name:           session.name,
          color:          session.color,
          sf:             session.sf,
          work_date:      session.date,
          highlight_data,
          pen_data,
          // Markers are stored as raw image-space pixel coords with no
          // embedded reference — unlike hlCanvas/penCanvas (a PNG's own
          // width/height IS that reference), so bundle the image size they
          // were captured against alongside them, or a device with a
          // different activePage.image size (e.g. iPad's capped tiled
          // resolution vs. desktop's full one) has no way to rescale them.
          count_data:     session.countMarkers?.length > 0
            ? { w: activePage.image.width, h: activePage.image.height, markers: session.countMarkers }
            : null,
          crew_size:      session.crewSize ?? null,
          hours_worked:   session.hoursWorked ?? null,
          total_hours:    session.totalHours ?? null,
          lf:             session.lf || null,
          // Lines are stored as raw image-space points with no embedded
          // reference, same reasoning as count_data — bundle the image size
          // they were captured against so another device can rescale them.
          lf_data:        session.lfLines?.length > 0
            ? { w: activePage.image.width, h: activePage.image.height, lines: session.lfLines }
            : null,
          text_data:      session.textLabels?.length > 0
            ? { w: activePage.image.width, h: activePage.image.height, labels: session.textLabels }
            : null,
          photos,
          unit_of_measure: activePage.unitOfMeasure || 'SF',
          tag_id:         session.tagId || null,
          updated_at:     new Date().toISOString(),
        }

        // .select().single() pulls the inserted row's id back so it can be
        // stashed on the local session object below — without it, editing or
        // deleting a session you just saved (same visit, before any reload)
        // had no supabaseId to target, so saveEdit/deleteSession silently
        // no-op'd: the local UI updated but nothing reached the database.
        let { data, error } = await supabase.from('sessions').insert(insertPayload).select('id').single()
        if (error && /crew_size|hours_worked/.test(error.message)) {
          // Pre-migration DB — retry without the not-yet-existing columns so
          // the session still saves (see the ALTER TABLE note at the top of
          // this file), loudly telling the user their crew/hours were dropped.
          console.warn('[Canvas] crew_size/hours_worked columns missing on insert, retrying without them.')
          const { crew_size, hours_worked, ...rest } = insertPayload
          ;({ data, error } = await supabase.from('sessions').insert(rest).select('id').single())
          if (!error && (session.crewSize != null || session.hoursWorked != null)) {
            alert('Session saved, but Crew Size / Hours Worked were NOT saved — the database is missing those columns. Run the migration noted at the top of Canvas.jsx (crew_size/hours_worked ALTER TABLE) in the Supabase SQL editor, then re-enter them via the session\'s edit (pencil) button.')
          }
        }
        if (error && /\btotal_hours\b/.test(error.message)) {
          // Separate migration from crew_size/hours_worked — falls back on
          // its own so a DB that already has those two but not this one
          // doesn't lose them here too.
          console.warn('[Canvas] total_hours column missing on insert, retrying without it.')
          const { total_hours, ...rest } = insertPayload
          ;({ data, error } = await supabase.from('sessions').insert(rest).select('id').single())
          if (!error && session.totalHours != null) {
            alert('Session saved, but the Total Hours override was NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (total_hours ALTER TABLE) in the Supabase SQL editor, then re-enter it via the session\'s edit (pencil) button.')
          }
        }
        if (error && /\blf\b|lf_data/.test(error.message)) {
          // Same idea, for the newer lf/lf_data columns specifically.
          console.warn('[Canvas] lf/lf_data columns missing on insert, retrying without them.')
          const { lf, lf_data, ...rest } = insertPayload
          ;({ data, error } = await supabase.from('sessions').insert(rest).select('id').single())
          if (!error && session.lf) {
            alert('Session saved, but Linear Footage was NOT saved — the database is missing those columns. Run the migration noted at the top of Canvas.jsx (lf/lf_data ALTER TABLE) in the Supabase SQL editor, then redraw the line(s) via Paint More.')
          }
        }
        if (error && /\bphotos\b/.test(error.message)) {
          // Same idea, for the photos column.
          console.warn('[Canvas] photos column missing on insert, retrying without it.')
          const { photos: _photos, ...rest } = insertPayload
          ;({ data, error } = await supabase.from('sessions').insert(rest).select('id').single())
          if (!error && session.photos?.length) {
            alert('Session saved, but Photos were NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (photos ALTER TABLE) in the Supabase SQL editor, then re-add them via the session\'s edit (pencil) button.')
          }
        }
        if (error && /text_data/.test(error.message)) {
          // Same idea, for the newer text_data column.
          console.warn('[Canvas] text_data column missing on insert, retrying without it.')
          const { text_data, ...rest } = insertPayload
          ;({ data, error } = await supabase.from('sessions').insert(rest).select('id').single())
          if (!error && session.textLabels?.length) {
            alert('Session saved, but Text labels were NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (text_data ALTER TABLE) in the Supabase SQL editor, then re-add them via Paint More.')
          }
        }
        if (error && /unit_of_measure/.test(error.message)) {
          // Same idea, for the newer per-page unit-of-measure column — silent
          // drop is fine here (unlike the others above), since nothing in
          // this file reads sessions.unit_of_measure back; losing it costs
          // nothing but a denormalized convenience field for future reports.
          console.warn('[Canvas] unit_of_measure column missing on sessions, retrying without it.')
          const { unit_of_measure, ...rest } = insertPayload
          ;({ data, error } = await supabase.from('sessions').insert(rest).select('id').single())
        }
        if (error && /\btag_id\b/.test(error.message)) {
          // Same idea, for the newer tag_id (category) column.
          console.warn('[Canvas] tag_id column missing on sessions, retrying without it.')
          const { tag_id, ...rest } = insertPayload
          ;({ data, error } = await supabase.from('sessions').insert(rest).select('id').single())
          if (!error && session.tagId) {
            alert('Session saved, but its Category was NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (tag_id ALTER TABLE) in the Supabase SQL editor, then re-select it via the session\'s edit (pencil) button.')
          }
        }
        if (error && /row-level security/i.test(error.message)) {
          // See supabase.js — the native app's WKWebView freezes JS timers
          // while backgrounded, so the background token-refresh timer can
          // miss a renewal and leave an expired access token in place.
          // Force a fresh one and retry once before giving up and losing
          // the markup.
          console.warn('[Canvas] Insert rejected by RLS, refreshing session and retrying once:', error.message)
          const { error: refreshErr } = await supabase.auth.refreshSession()
          if (!refreshErr) {
            ;({ data, error } = await supabase.from('sessions').insert(insertPayload).select('id').single())
          }
        }
        if (error) throw error
        if (data?.id) session.supabaseId = data.id
        console.log('[Canvas] Session saved to Supabase, id:', data?.id)
        if (photoResult.failed.length > 0) await queueFailedPhotos(session, photoResult.failed, photos)
        return true
      } catch (err) {
        if (isNetworkError(err)) {
          // No signal (or a flaky in-building connection that dropped
          // mid-request) — queue it with the same fields/blobs rather than
          // just failing and losing the work, which used to only survive by
          // luck if the original request happened to still be pending when
          // a connection came back.
          console.warn('[Canvas] Save could not reach the network — queuing for offline sync:', err)
          try {
            // Reuses the blobs already computed above — no need to re-encode.
            session._offlineOpId = await enqueueSessionOp({
              kind: 'insert', pageId, projectId: dbProjectId, userId: user.id, storageKey,
              localSessionId: session.id, hlBlob, penBlob,
              newPhotoBlobs: session._pendingPhotoFiles || [], keptPhotoUrls: [],
              fields,
            })
            session._offlinePending = true
            updatePendingSyncBadge()
            showToast('No connection — saved on this device, will sync automatically')
            return true
          } catch (queueErr) {
            console.error('[Canvas] Failed to queue session for offline sync:', queueErr)
            showToast('Save failed: ' + (queueErr.message || 'check console'), true)
            return false
          }
        }
        console.error('[Canvas] Failed to save session:', err)
        showToast('Save failed: ' + (err.message || 'check console'), true)
        return false
      }
    }

    async function deleteSession(pgId, sId, e) {
      e.stopPropagation()
      const pg = pages.find(p => p.id === pgId); if (!pg) return
      const sess = pg.sessions.find(s => s.id === sId)
      if (!confirm(`Delete session "${sess?.name || 'Untitled'}"? This cannot be undone.`)) return
      pg.sessions = pg.sessions.filter(s => s.id !== sId)
      if (soloSession?.id === sId) soloSession = null
      invalidateSessions(); redrawAll(); renderSessions(); updateSF()
      // A session created entirely offline has no supabaseId yet — its
      // initial save (and any other queued op for it, like a still-pending
      // photo upload) is still sitting in the sync queue. Cancel all of it
      // first — otherwise a later sync would still insert/update the row,
      // resurrecting a session the user just deleted.
      await cancelOpsForSession({ supabaseId: sess?.supabaseId, localSessionId: sess?.id })
      if (sess?.supabaseId) {
        deletedSessionIds.add(sess.supabaseId)
        try {
          const { error } = await supabase.from('sessions').delete().eq('id', sess.supabaseId)
          if (error) throw error
        } catch (err) {
          if (!isNetworkError(err)) {
            console.error('[Canvas] Failed to delete session:', err)
            showToast('Delete failed: ' + (err.message || 'check console'), true)
            return
          }
          // No connection right now — this used to just silently fail here,
          // so the "deleted" session would reappear as soon as the page next
          // loaded from the network instead of the offline cache. Queue the
          // delete so it actually happens once a connection comes back.
          console.warn('[Canvas] Delete could not reach the network — queuing for offline sync:', err)
          await enqueueSessionOp({
            kind: 'delete', pageId, projectId: dbProjectId, userId: user.id,
            supabaseId: sess.supabaseId, storageKey: `${sess.supabaseId}_delete_${Date.now()}`,
          })
          updatePendingSyncBadge()
          showToast('No connection — this delete will sync automatically')
        }
      }
    }

    function toggleSolo(sess) {
      soloSession = (soloSession?.id === sess.id) ? null : sess
      redrawAll(); renderSessions(); updateSF()
    }

    function renderSessions() {
      const list  = sessionListRef.current
      const empty = emptyMsgRef.current
      const all   = []
      pages.forEach(pg => pg.sessions.forEach(s => all.push({s, pg})))
      // Newest work date first, oldest last — sessions are otherwise still in
      // whatever order they were loaded/created in, so a session logged today
      // for earlier work (backdated via "Date Performed") used to show up
      // wherever it was created instead of sinking to the bottom with the
      // rest of that date's work.
      all.sort((a, b) => (b.s.date + (b.s.time || '')).localeCompare(a.s.date + (a.s.time || '')))
      list.querySelectorAll('.ct-scard').forEach(c => c.remove())
      if (!all.length) { empty.style.display = 'block'; return }
      empty.style.display = 'none'
      all.forEach(({s, pg}) => {
        const card = document.createElement('div')
        card.className = 'ct-scard' + (soloSession?.id === s.id ? ' solo' : '')

        const editBtn = document.createElement('button')
        editBtn.innerHTML = '<svg width="12" height="12" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z"/></svg>'
        editBtn.title = 'Edit'
        editBtn.style.cssText = 'background:none;border:none;cursor:pointer;padding:2px 4px;opacity:0.6;display:inline-flex;align-items:center;color:var(--ct-muted);'
        editBtn.onmouseenter = () => { editBtn.style.opacity = '1' }
        editBtn.onmouseleave = () => { editBtn.style.opacity = '0.6' }
        editBtn.addEventListener('click', ev => openEditModal(pg.id, s.id, ev))

        const delBtn = document.createElement('button')
        delBtn.textContent = '✕'; delBtn.title = 'Delete'
        delBtn.style.cssText = 'background:none;border:none;cursor:pointer;padding:2px 4px;font-size:12px;color:#ef4444;opacity:0.6;'
        delBtn.onmouseenter = () => { delBtn.style.opacity = '1' }
        delBtn.onmouseleave = () => { delBtn.style.opacity = '0.6' }
        delBtn.addEventListener('click', ev => deleteSession(pg.id, s.id, ev))

        const top = document.createElement('div'); top.className = 'ct-scard-top'
        // Highlight color dot (what was actually painted) + session name
        const dot = document.createElement('div'); dot.className = 'ct-scard-dot'
        dot.style.background = s.color || s.userColor || '#4ade80'
        dot.title = s.userName || s.name
        const nm  = document.createElement('div'); nm.className = 'ct-scard-name'; nm.textContent = s.name
        const sb  = document.createElement('span'); sb.className = 'ct-solo-badge'; sb.textContent = 'SOLO'
        top.append(dot, nm, sb, editBtn, delBtn)

        const sfDiv = document.createElement('div'); sfDiv.className = 'ct-scard-sf'
        const _count = s.count ?? s.countMarkers?.length ?? 0
        const _lf = s.lf || 0
        const parts = []
        if (s.sf > 0) parts.push(`${Math.round(s.sf).toLocaleString()} SF`)
        if (_lf > 0) parts.push(`${Math.round(_lf).toLocaleString()} LF`)
        if (_count > 0) parts.push(`${_count} items`)
        sfDiv.textContent = parts.length ? parts.join(' · ') : '0 SF'
        card.append(top, sfDiv)

        const metaDiv = document.createElement('div'); metaDiv.className = 'ct-scard-meta'
        // Category badge first, same line as the rest of the metadata
        // (project/date/time/user) rather than competing with the name
        // and edit/delete buttons for room on the crowded top row — only
        // resolvable for the active page's own sessions (pageTags is that
        // one page's tag list; a card for a different page in this
        // cross-page list is left without one rather than fetching that
        // other page's tags just to label it).
        if (s.tagId && pg.id === activePage?.id) {
          const catTag = pageTags.find(t => t.id === s.tagId)
          if (catTag) {
            const catBadge = document.createElement('span'); catBadge.className = 'ct-scard-cat'
            const catDot = document.createElement('span'); catDot.className = 'ct-scard-cat-dot'
            catDot.style.background = categoryColor(catTag.id)
            catBadge.append(catDot, document.createTextNode(catTag.name))
            metaDiv.appendChild(catBadge)
          }
        }
        metaDiv.appendChild(document.createTextNode([pg.name, formatMD(s.date), s.time, (s.userName || s.name)].filter(Boolean).join(' · ')))
        card.appendChild(metaDiv)

        if (s.photos && s.photos.length > 0) {
          const photoRow = document.createElement('div'); photoRow.className = 'ct-scard-photos'
          // s.photos holds bare Storage paths (floor-plans is private) —
          // each thumbnail resolves its own signed URL asynchronously and
          // fills itself in once ready, rather than making this whole
          // (synchronous, frequently-called) render function async.
          s.photos.forEach(storedPath => {
            const thumb = document.createElement('img')
            thumb.className = 'ct-scard-photo'; thumb.alt = 'Completion photo'
            let resolvedUrl = null
            resolveStorageUrl(storedPath).then(signed => { resolvedUrl = signed; if (signed) thumb.src = signed })
            thumb.addEventListener('click', ev => { ev.stopPropagation(); if (resolvedUrl) window.open(resolvedUrl, '_blank') })
            photoRow.appendChild(thumb)
          })
          card.appendChild(photoRow)
        }

        card.addEventListener('click', () => toggleSolo(s))
        list.appendChild(card)
      })
    }

    // ── CATEGORIES (session-level tags: isolate/filter the canvas) ────────────
    // Builds the category <select> options (Save/Edit Session modals) and the
    // filter chip bar from pageTags, once it's loaded — a no-op (both stay
    // empty/hidden) for a page with no tags attached, same as before any of
    // this existed. Re-run is safe/idempotent (innerHTML reset each time), so
    // callers don't need to worry about calling it more than once.
    function renderCategoryTagsUI() {
      const hasTags = pageTags.length > 0
      if (saveCategoryFieldRef.current) saveCategoryFieldRef.current.style.display = hasTags ? '' : 'none'
      if (editCategoryFieldRef.current) editCategoryFieldRef.current.style.display = hasTags ? '' : 'none'
      if (hdrFilterBoxRef.current) hdrFilterBoxRef.current.style.display = hasTags ? '' : 'none'
      for (const sel of [saveCategoryRef.current, editCategoryRef.current]) {
        if (!sel) continue
        const prev = sel.value
        sel.innerHTML = ''
        if (!hasTags) continue
        const none = document.createElement('option'); none.value = ''; none.textContent = '— None —'
        sel.appendChild(none)
        pageTags.forEach(t => {
          const opt = document.createElement('option'); opt.value = t.id; opt.textContent = t.name
          sel.appendChild(opt)
        })
        if (prev) sel.value = prev
      }
      const bar = categoryFilterBarRef.current
      if (!bar) return
      bar.innerHTML = ''
      bar.style.display = hasTags ? 'flex' : 'none'
      if (!hasTags) return
      const lbl = document.createElement('span'); lbl.className = 'ct-cat-bar-lbl'; lbl.textContent = 'Isolate'
      bar.appendChild(lbl)
      const allChip = document.createElement('div')
      allChip.className = 'ct-cat-chip' + (activeCategoryFilter.size === 0 ? ' active' : '')
      allChip.textContent = 'All'
      allChip.addEventListener('click', () => clearCategoryFilter())
      bar.appendChild(allChip)
      pageTags.forEach(t => {
        const chip = document.createElement('div')
        chip.className = 'ct-cat-chip' + (activeCategoryFilter.has(t.id) ? ' active' : '')
        const dot = document.createElement('span'); dot.className = 'ct-cat-chip-dot'; dot.style.background = categoryColor(t.id)
        chip.append(dot, document.createTextNode(t.name))
        chip.addEventListener('click', () => toggleCategoryFilter(t.id))
        bar.appendChild(chip)
      })
      const uncatChip = document.createElement('div')
      uncatChip.className = 'ct-cat-chip' + (activeCategoryFilter.has(UNCATEGORIZED) ? ' active' : '')
      uncatChip.textContent = 'Uncategorized'
      uncatChip.addEventListener('click', () => toggleCategoryFilter(UNCATEGORIZED))
      bar.appendChild(uncatChip)
    }

    // Toggling a chip on/off re-derives every session's _catHidden from
    // scratch rather than patching just the one category — simpler, and
    // cheap enough (a page's session count is nowhere near perf-sensitive
    // here) given how rarely this fires compared to drawing itself.
    function applyCategoryFilterVisibility() {
      if (!activePage) return
      const filtering = activeCategoryFilter.size > 0
      activePage.sessions.forEach(s => {
        s._catHidden = filtering && !activeCategoryFilter.has(s.tagId || UNCATEGORIZED)
      })
      invalidateSessions(); redrawAll(); updateSF(); renderSessions()
      // "Total SF/LF/EA" now reflects just the isolated category(ies)
      // rather than the whole sheet (see updateSF's own cachedTotalSF
      // comment) — the "Showing" stat says which, rather than silently
      // changing what "Total SF" means without saying so.
      if (hdrFilterRef.current) {
        const names = [...activeCategoryFilter].map(k => k === UNCATEGORIZED ? 'Uncategorized' : pageTags.find(t => t.id === k)?.name).filter(Boolean)
        hdrFilterRef.current.textContent = (!filtering || !names.length) ? 'All' : names.join(' + ')
      }
    }
    function toggleCategoryFilter(key) {
      if (activeCategoryFilter.has(key)) activeCategoryFilter.delete(key)
      else activeCategoryFilter.add(key)
      renderCategoryTagsUI(); applyCategoryFilterVisibility()
    }
    function clearCategoryFilter() {
      if (activeCategoryFilter.size === 0) return
      activeCategoryFilter = new Set()
      renderCategoryTagsUI(); applyCategoryFilterVisibility()
    }

    // ── DRAFT (localStorage) ──────────────────────────────────────────────────
    function saveDraft() {
      try {
        // Only save lightweight state, not canvas image data
        const draft = {
          scale: activePage?.scale || '1:8',
          color: activeColor,
          brushSize,
          timestamp: Date.now(),
        }
        localStorage.setItem(`draft_${pageId}`, JSON.stringify(draft))
      } catch (e) {
        console.warn('[Canvas] Draft save failed:', e)
      }
    }

    function loadDraft() {
      try {
        const raw = localStorage.getItem(`draft_${pageId}`)
        if (!raw) return
        const draft = JSON.parse(raw)
        const age = Date.now() - (draft.savedAt || 0)
        if (age > 7 * 24 * 60 * 60 * 1000) { localStorage.removeItem(`draft_${pageId}`); return } // expire after 7 days

        if (draft.hlData) {
          const img = new Image()
          img.onload = () => { liveHlCtx.drawImage(img, 0, 0); redrawHL(); updateUnsaved(true) }
          img.src = draft.hlData
        }
        if (draft.penData) {
          const img = new Image()
          img.onload = () => { livePenCtx.drawImage(img, 0, 0); redrawPen() }
          img.src = draft.penData
        }
        if (draft.countMarkers?.length > 0) {
          liveCountMarkers = draft.countMarkers
          drawMarkersLayer(); updateUnsaved(true)
        }
        if (draft.hlData || draft.penData || draft.countMarkers?.length > 0) {
          console.log('[Canvas] Draft restored from localStorage')
        }
      } catch (e) { console.warn('[Canvas] Draft load failed:', e) }
    }

    // ── CONTEXT MENU ──────────────────────────────────────────────────────────
    function syncCtxToolBtns() {
      if (ctxBtnHlRef.current)  ctxBtnHlRef.current.className  = 'ct-ctx-tbtn' + (tool === 'highlight' ? ' t-hl' : '')
      if (ctxBtnPenRef.current) ctxBtnPenRef.current.className = 'ct-ctx-tbtn' + (tool === 'pen'       ? ' t-pen' : '')
      if (ctxBtnErRef.current)  ctxBtnErRef.current.className  = 'ct-ctx-tbtn' + (tool === 'erase'     ? ' t-er' : '')
    }
    function ctxSetTool(t) { setTool(t); syncCtxToolBtns(); closeCtxMenu() }
    function ctxBrushChange(val) {
      brushSize = parseInt(val)
      if (brushValRef.current) brushValRef.current.textContent = val
      if (brushRangeRef.current) brushRangeRef.current.value = val
      if (ctxBrushValRef.current) ctxBrushValRef.current.textContent = val
    }
    function openCtxMenu(x, y) {
      if (ctxBrushRef.current) ctxBrushRef.current.value = brushSize
      if (ctxBrushValRef.current) ctxBrushValRef.current.textContent = brushSize
      ctxColorsRef.current.querySelectorAll('.ct-ctx-cc').forEach((el, i) => el.classList.toggle('sel', COLORS[i] === activeColor))
      syncCtxToolBtns()
      const menu = ctxMenuRef.current; menu.style.display = 'block'
      menu.style.left = Math.min(x, window.innerWidth - 208) + 'px'
      menu.style.top  = Math.min(y, window.innerHeight - 230) + 'px'
    }
    function closeCtxMenu() { if (ctxMenuRef.current) ctxMenuRef.current.style.display = 'none' }

    // ── EDIT MODAL ────────────────────────────────────────────────────────────
    function openEditModal(pgId, sId, e) {
      e.stopPropagation()
      const pg = pages.find(p => p.id === pgId); if (!pg) return
      const s  = pg.sessions.find(x => x.id === sId); if (!s) return
      editTarget = {pg, s}
      if (editNameRef.current) editNameRef.current.value = s.name
      if (editSFRef.current) editSFRef.current.value = Math.round(s.sf)
      if (editLFRef.current) editLFRef.current.value = s.lf ? Math.round(s.lf) : ''
      if (editDateRef.current) editDateRef.current.value = s.date || ''
      if (editCountRef.current) editCountRef.current.textContent = (s.count ?? s.countMarkers?.length ?? 0) + ' items'
      if (editColorsRef.current) editColorsRef.current.querySelectorAll('.ct-modal-cc').forEach(el => el.classList.toggle('sel', el.dataset.c === s.color))
      if (editCrewRef.current) editCrewRef.current.value = s.crewSize ?? ''
      if (editHoursRef.current) editHoursRef.current.value = s.hoursWorked ?? ''
      // Only meaningful for a session on the currently active page — the
      // select's own options are that page's pageTags, so a session
      // belonging to a different page (this list spans every page in the
      // scope) just can't be shown a matching option here.
      if (editCategoryRef.current) editCategoryRef.current.value = s.tagId || ''
      if (s.totalHours != null) {
        editTotalHoursTouched = true
        if (editTotalHoursRef.current) editTotalHoursRef.current.value = formatTotalHours(s.totalHours)
      } else {
        editTotalHoursTouched = false
        updateEditTotalHours()
      }
      editKeptPhotoUrls = [...(s.photos || [])]
      editPendingPhotos = []
      renderEditPhotos()
      if (editModalRef.current) editModalRef.current.classList.add('open')
    }
    function closeEditModal() { if (editModalRef.current) editModalRef.current.classList.remove('open') }
    async function saveEdit() {
      if (!editTarget) return
      const {s} = editTarget
      const newName = editNameRef.current?.value.trim()
      const newDate = editDateRef.current?.value
      const sel     = editColorsRef.current?.querySelector('.ct-modal-cc.sel')
      const crewRaw  = editCrewRef.current?.value
      const hoursRaw = editHoursRef.current?.value
      const totalRaw = editTotalHoursRef.current?.value
      const newCrew  = crewRaw  ? parseInt(crewRaw, 10) : null
      const newHours = hoursRaw ? parseFloat(hoursRaw) : null
      const newTotalHours = resolveTotalHours(crewRaw, hoursRaw, totalRaw)
      // SF/LF/Count are read-only here on purpose (see the disabled inputs
      // below) — they're derived from the actual painted markup, and typing
      // a number in directly (bypassing the markup entirely) is exactly the
      // habit this is meant to prevent. The only way to change them is
      // "Edit Markup", which recalculates from the canvas on commit. This
      // used to also silently round both values to whole numbers on every
      // save (even ones that never touched these fields), since the number
      // input's displayed value was itself rounded and got read back in.
      if (newName) s.name = newName
      if (newDate) s.date = newDate
      if (sel) s.color = sel.dataset.c
      s.crewSize    = (newCrew != null && !isNaN(newCrew)) ? newCrew : null
      s.hoursWorked = (newHours != null && !isNaN(newHours)) ? newHours : null
      s.totalHours  = newTotalHours
      // Only present (and so only ever changed here) for a session on the
      // currently active page — see openEditModal's own note on why a
      // different page's session can't be shown/edited here.
      if (editCategoryRef.current) {
        s.tagId = editCategoryRef.current.value || null
        s._catHidden = activeCategoryFilter.size > 0 && !activeCategoryFilter.has(s.tagId || UNCATEGORIZED)
      }
      const newPhotoFiles = editPendingPhotos
      const keptPhotoUrls = editKeptPhotoUrls
      editPendingPhotos = []; editKeptPhotoUrls = []
      editTarget = null; closeEditModal(); invalidateSessions()
      renderSessions(); updateSF(); redrawAll()
      const photoResult = await uploadPhotosToStorage(newPhotoFiles, s.supabaseId || Date.now())
      s.photos = [...keptPhotoUrls, ...photoResult.urls]
      renderSessions()
      if (photoResult.failed.length > 0) await queueFailedPhotos(s, photoResult.failed, s.photos)
      if (s.supabaseId) {
        console.log('[Canvas] Updating session in Supabase:', s.supabaseId, s.name)
        const editFields = { name: s.name, color: s.color, sf: s.sf, lf: s.lf || null, work_date: s.date, crew_size: s.crewSize, hours_worked: s.hoursWorked, total_hours: s.totalHours, tag_id: s.tagId ?? null }
        const payload = { ...editFields, photos: s.photos }
        try {
          let { error } = await supabase.from('sessions').update(payload).eq('id', s.supabaseId)
          let crewHoursDropped = false
          if (error && /crew_size|hours_worked/.test(error.message)) {
            // Pre-migration DB — retry without the not-yet-existing columns.
            // This "succeeds" (name/color/sf still save) but silently drops
            // crew/hours, which looked like data loss before this alert existed
            // — loud on purpose so it's never mistaken for a real save.
            console.warn('[Canvas] crew_size/hours_worked columns missing, retrying without them — run the migration noted at the top of this file.')
            crewHoursDropped = true
            const { crew_size, hours_worked, ...rest } = payload
            ;({ error } = await supabase.from('sessions').update(rest).eq('id', s.supabaseId))
          }
          if (!error && crewHoursDropped) {
            alert('Session saved, but Crew Size / Hours Worked were NOT saved — the database is missing those columns. Run the migration noted at the top of Canvas.jsx (crew_size/hours_worked ALTER TABLE) in the Supabase SQL editor, then re-enter them.')
          }
          let totalHoursDropped = false
          if (error && /\btotal_hours\b/.test(error.message)) {
            console.warn('[Canvas] total_hours column missing, retrying without it — run the migration noted at the top of this file.')
            totalHoursDropped = true
            const { total_hours, ...rest } = payload
            ;({ error } = await supabase.from('sessions').update(rest).eq('id', s.supabaseId))
          }
          if (!error && totalHoursDropped) {
            alert('Session saved, but the Total Hours override was NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (total_hours ALTER TABLE) in the Supabase SQL editor, then re-enter it.')
          }
          let lfDropped = false
          if (error && /\blf\b/.test(error.message)) {
            console.warn('[Canvas] lf column missing, retrying without it — run the migration noted at the top of this file.')
            lfDropped = true
            const { lf, ...rest } = payload
            ;({ error } = await supabase.from('sessions').update(rest).eq('id', s.supabaseId))
          }
          if (!error && lfDropped) {
            alert('Session saved, but Linear Footage was NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (lf/lf_data ALTER TABLE) in the Supabase SQL editor, then re-enter it.')
          }
          let photosDropped = false
          if (error && /\bphotos\b/.test(error.message)) {
            console.warn('[Canvas] photos column missing, retrying without it — run the migration noted at the top of this file.')
            photosDropped = true
            const { photos, ...rest } = payload
            ;({ error } = await supabase.from('sessions').update(rest).eq('id', s.supabaseId))
          }
          if (!error && photosDropped) {
            alert('Session saved, but Photos were NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (photos ALTER TABLE) in the Supabase SQL editor, then re-add them.')
          }
          let tagDropped = false
          if (error && /\btag_id\b/.test(error.message)) {
            console.warn('[Canvas] tag_id column missing, retrying without it — run the migration noted at the top of this file.')
            tagDropped = true
            const { tag_id, ...rest } = payload
            ;({ error } = await supabase.from('sessions').update(rest).eq('id', s.supabaseId))
          }
          if (!error && tagDropped) {
            alert('Session saved, but its Category was NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (tag_id ALTER TABLE) in the Supabase SQL editor, then re-select it.')
          }
          if (error) throw error
          showToast('Session updated!')
        } catch (err) {
          if (isNetworkError(err)) {
            // No signal — this used to be an unhandled promise rejection
            // (saveEdit is called fire-and-forget from the modal's onClick,
            // with nothing to catch it), meaning the edit silently vanished
            // with no indication to the user at all. Queue it instead.
            console.warn('[Canvas] saveEdit could not reach the network — queuing for offline sync:', err)
            try {
              await enqueueSessionOp({
                kind: 'update', pageId, projectId: dbProjectId, userId: user.id,
                storageKey: `${s.supabaseId}_${Date.now()}`, supabaseId: s.supabaseId,
                localSessionId: s.id, hlBlob: null, penBlob: null,
                newPhotoBlobs: [], keptPhotoUrls: s.photos || [],
                fields: editFields,
              })
              s._offlinePending = true
              updatePendingSyncBadge()
              showToast('No connection — saved on this device, will sync automatically')
            } catch (queueErr) {
              console.error('[Canvas] Failed to queue session edit for offline sync:', queueErr)
              alert('Failed to save session edit: ' + (queueErr.message || String(queueErr)))
            }
          } else {
            console.error('[Canvas] saveEdit update failed:', err)
            alert('Failed to save session edit: ' + (err.message || JSON.stringify(err)))
          }
        }
      }
    }

    // ── PAINT MORE ────────────────────────────────────────────────────────────
    function startPaintEdit() {
      if (!editTarget) return
      const {s} = editTarget
      activeRect = null; rectHandle = null
      activePoly = null; polyDragMode = null; polyVertexIdx = null
      activeLFLine = null; lfDragMode = null; lfVertexIdx = null
      drawCtx.clearRect(0, 0, cW, cH)
      closeEditModal(); editingSession = true; ensureLive()
      // Hide session first so count markers don't double during load
      s._hidden = true; invalidateSessions()
      liveHlCtx.clearRect(0, 0, liveHlCanvas.width, liveHlCanvas.height)
      livePenCtx.clearRect(0, 0, livePenCanvas.width, livePenCanvas.height)
      if (s.hlCanvas)  liveHlCtx.drawImage(s.hlCanvas, 0, 0)
      if (s.penCanvas) livePenCtx.drawImage(s.penCanvas, 0, 0)
      liveCountMarkers = s.countMarkers ? [...s.countMarkers] : []
      liveLFLines = s.lfLines ? s.lfLines.map(l => ({...l, points: l.points.map(p => ({...p}))})) : []
      liveTextLabels = s.textLabels ? s.textLabels.map(t => ({...t})) : []
      undoStack = [{
        hl:  liveHlCtx.getImageData(0, 0, liveHlCanvas.width, liveHlCanvas.height),
        pen: livePenCtx.getImageData(0, 0, livePenCanvas.width, livePenCanvas.height),
        cnt: [...liveCountMarkers],
        lf:  snapshotLFLines(),
        txt: [...liveTextLabels],
      }]
      // Resume with the same color the session was painted in, so new
      // strokes look consistent with the existing markup while editing
      // (final render always re-tints to s.color regardless, but the color
      // picked here is what the live preview shows before that happens).
      if (s.color) pickColor(s.color)
      // Auto-select tool: count if the session is count-only; LF if it's
      // LF-only (this used to fall through to rect, which left the LF
      // tool's own Undo-pop-last-line — the only way to remove an old LF
      // line — unreachable without first noticing and manually switching
      // tools); pen if it's pen-only; otherwise rect — the app's default
      // tool for area work. A baked rectangle and a freehand highlight
      // stroke are the same pixels once saved, so there's no way to tell
      // which one originally made an SF-bearing session; defaulting to rect
      // (rather than highlight) matches how it's used everywhere else.
      // Every tool (including Count) stays reachable afterward via the
      // sidebar, so this is just a starting guess, not a restriction.
      const hasHL  = canvasHasPixels(liveHlCanvas, liveHlCtx)
      const hasPen = canvasHasPixels(livePenCanvas, livePenCtx)
      const hasLF  = liveLFLines.length > 0
      if (!hasHL && !hasPen && !hasLF && liveCountMarkers.length > 0) {
        setTool('count')
      } else if (hasLF && !hasHL && !hasPen) {
        setTool('lf')
      } else if (hasPen && !hasHL) {
        setTool('pen')
      } else {
        setTool('rect')
      }
      if (editBannerRef.current) editBannerRef.current.classList.add('show')
      if (editBannerTxtRef.current) editBannerTxtRef.current.textContent = 'Editing: ' + s.name + ' — paint to add more, then tap Update'
      if (!footerRef.current) return
      footerRef.current.innerHTML = `
        <button class="ct-fb" id="ct-undo-btn" title="Undo (Ctrl+Z)">Undo</button>
        <button class="ct-fb danger" id="ct-cancel-edit-btn">Cancel</button>
        <button class="ct-fb export" id="ct-commit-edit-btn">Update Session</button>
      `
      footerRef.current.querySelector('#ct-undo-btn').addEventListener('click', undoLast)
      footerRef.current.querySelector('#ct-cancel-edit-btn').addEventListener('click', cancelSessionEdit)
      footerRef.current.querySelector('#ct-commit-edit-btn').addEventListener('click', commitSessionEdit)
      redrawAll(); updateSF()
    }

    function cancelSessionEdit() {
      if (!editTarget) return
      activeRect = null; rectHandle = null
      activePoly = null; polyDragMode = null; polyVertexIdx = null
      activeLFLine = null; lfDragMode = null; lfVertexIdx = null
      drawCtx.clearRect(0, 0, cW, cH)
      editTarget.s._hidden = false; editingSession = false; editTarget = null
      ensureLive()
      liveHlCtx.clearRect(0, 0, liveHlCanvas.width, liveHlCanvas.height)
      livePenCtx.clearRect(0, 0, livePenCanvas.width, livePenCanvas.height)
      liveCountMarkers = []; liveLFLines = []; liveTextLabels = []; undoStack = []; invalidateSessions()
      if (editBannerRef.current) editBannerRef.current.classList.remove('show')
      restoreFooter(); redrawAll(); updateSF(); renderSessions()
    }

    function commitSessionEdit() {
      if (!editTarget) return
      if (activeRect) bakeActiveRect()
      if (activePoly) bakePolygon()
      if (activeLFLine) commitLFLine()
      const {s} = editTarget
      const newHL  = document.createElement('canvas')
      newHL.width  = liveHlCanvas.width;  newHL.height = liveHlCanvas.height
      const newHLCtx = newHL.getContext('2d')
      if (newHLCtx && newHL.width > 0) newHLCtx.drawImage(liveHlCanvas, 0, 0)
      const newPen = document.createElement('canvas')
      newPen.width = livePenCanvas.width; newPen.height = livePenCanvas.height
      const newPenCtx = newPen.getContext('2d')
      if (newPenCtx && newPen.width > 0) newPenCtx.drawImage(livePenCanvas, 0, 0)
      s.hlCanvas = newHL; s.penCanvas = newPen
      s.countMarkers = [...liveCountMarkers]; s.count = liveCountMarkers.length
      s.lfLines = liveLFLines.map(l => ({...l, points: l.points.map(p => ({...p}))}))
      s.lf = liveLFLines.reduce((a, l) => a + toLF(lineLengthPx(l.points)), 0)
      s.textLabels = liveTextLabels.map(t => ({...t}))
      s._hidden = false
      // Recalculate SF from updated highlight canvas
      const hlCtx2 = newHL.width > 0 && newHL.height > 0 ? newHL.getContext('2d') : null
      const d = hlCtx2 ? hlCtx2.getImageData(0, 0, newHL.width, newHL.height).data : []
      let px = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 10) px++
      s.sf = activePage?.ppf ? px / (activePage.ppf * activePage.ppf) : s.sf
      liveHlCtx.clearRect(0, 0, liveHlCanvas.width, liveHlCanvas.height)
      livePenCtx.clearRect(0, 0, livePenCanvas.width, livePenCanvas.height)
      liveCountMarkers = []; liveLFLines = []; liveTextLabels = []; undoStack = []; editingSession = false; editTarget = null
      invalidateSessions(); if (editBannerRef.current) editBannerRef.current.classList.remove('show')
      restoreFooter(); redrawAll(); renderSessions(); updateSF()
      // Persist updated session to Supabase (fire-and-forget, uploads canvases
      // to Storage instead of inlining as base64 — see uploadCanvasToStorage)
      if (s.supabaseId) {
        const opFields = {
          name: s.name, color: s.color, sf: s.sf,
          count_data: s.countMarkers.length > 0
            ? { w: activePage.image.width, h: activePage.image.height, markers: s.countMarkers }
            : null,
          lf: s.lf || null,
          lf_data: s.lfLines?.length > 0
            ? { w: activePage.image.width, h: activePage.image.height, lines: s.lfLines }
            : null,
          text_data: s.textLabels?.length > 0
            ? { w: activePage.image.width, h: activePage.image.height, labels: s.textLabels }
            : null,
        }
        ;(async () => {
          // Computed once, up front, so uploadCanvasToStorage can reuse them
          // (instead of re-encoding the same canvas to PNG a second time)
          // and the offline queue below has them ready with no further
          // encoding if the upload/update fails for connectivity reasons.
          const hlBlob = await new Promise(r => newHL.toBlob(r, 'image/png'))
          const penBlob = newPen ? await new Promise(r => newPen.toBlob(r, 'image/png')) : null
          try {
            const [highlight_data, pen_data] = await Promise.all([
              uploadCanvasToStorage(newHL, s.supabaseId, 'hl', hlBlob).then(url => url || blobToDataURL(hlBlob)),
              newPen
                ? uploadCanvasToStorage(newPen, s.supabaseId, 'pen', penBlob).then(url => url || blobToDataURL(penBlob))
                : null,
            ])
            console.log('[Canvas] commitSessionEdit saving count_data:', JSON.stringify(opFields.count_data))
            // update, not upsert — this always targets an existing row
            // (guarded by s.supabaseId above), and upsert() is implemented as
            // INSERT ... ON CONFLICT DO UPDATE, which also evaluates the
            // INSERT-path RLS policy (auth.uid() = user_id) against the
            // attempted row. user_id was never included in this payload, so
            // that check saw it as NULL and rejected every edit save with
            // "new row violates row-level security policy" — a plain update()
            // only evaluates the UPDATE policy against the row already in the
            // table, which is what we actually want here.
            const updatePayload = { ...opFields, highlight_data, pen_data, updated_at: new Date().toISOString() }
            let { error } = await supabase.from('sessions').update(updatePayload).eq('id', s.supabaseId)
            if (error && /\blf\b|lf_data/.test(error.message)) {
              console.warn('[Canvas] lf/lf_data columns missing on update, retrying without them.')
              const { lf, lf_data: _lfData, ...rest } = updatePayload
              ;({ error } = await supabase.from('sessions').update(rest).eq('id', s.supabaseId))
              if (!error && s.lf) {
                alert('Session saved, but Linear Footage was NOT saved — the database is missing those columns. Run the migration noted at the top of Canvas.jsx (lf/lf_data ALTER TABLE) in the Supabase SQL editor.')
              }
            }
            if (error && /text_data/.test(error.message)) {
              console.warn('[Canvas] text_data column missing on update, retrying without it.')
              const { text_data: _textData, ...rest } = updatePayload
              ;({ error } = await supabase.from('sessions').update(rest).eq('id', s.supabaseId))
              if (!error && s.textLabels?.length) {
                alert('Session saved, but Text labels were NOT saved — the database is missing that column. Run the migration noted at the top of Canvas.jsx (text_data ALTER TABLE) in the Supabase SQL editor.')
              }
            }
            if (error) throw error
            console.log('[Canvas] Session updated in Supabase')
            showToast('Session updated!')
          } catch (err) {
            if (isNetworkError(err)) {
              // No signal — this "fire and forget" IIFE had no catch at all
              // before, so a network failure here was an unhandled promise
              // rejection: the paint update silently never reached the
              // database, with nothing telling the user it hadn't. Queue it.
              console.warn('[Canvas] commitSessionEdit could not reach the network — queuing for offline sync:', err)
              try {
                // Reuses the blobs already computed above — no need to re-encode.
                await enqueueSessionOp({
                  kind: 'update', pageId, projectId: dbProjectId, userId: user.id,
                  storageKey: `${s.supabaseId}_${Date.now()}`, supabaseId: s.supabaseId,
                  localSessionId: s.id, hlBlob, penBlob,
                  newPhotoBlobs: [], keptPhotoUrls: s.photos || [],
                  fields: opFields,
                })
                s._offlinePending = true
                updatePendingSyncBadge()
                showToast('No connection — saved on this device, will sync automatically')
              } catch (queueErr) {
                console.error('[Canvas] Failed to queue markup update for offline sync:', queueErr)
                alert('Failed to save session update: ' + (queueErr.message || String(queueErr)))
              }
              return
            }
            console.error('[Canvas] Failed to update session:', err)
            // upsert failing here (e.g. the "update your own sessions only"
            // RLS policy rejecting it) previously only logged to console and
            // silently skipped the success toast — easy to miss entirely,
            // especially on iPad with no console visible. Make it loud.
            alert('Failed to save session update: ' + (err.message || JSON.stringify(err)))
          }
        })()
      }
    }

    function restoreFooter() {
      if (!footerRef.current) return
      footerRef.current.innerHTML = `
        <button class="ct-fb" id="ct-undo-btn" title="Undo (Ctrl+Z)">Undo</button>
        <button class="ct-fb" id="ct-clear-btn">Clear</button>
        <button class="ct-fb" id="ct-save-btn" title="Save Session (Ctrl+S)">+ Save</button>
        <button class="ct-fb export" id="ct-history-btn" title="History (Ctrl+H)">History</button>
      `
      footerRef.current.querySelector('#ct-undo-btn').addEventListener('click', undoLast)
      footerRef.current.querySelector('#ct-clear-btn').addEventListener('click', () => {
        liveHlCtx.clearRect(0, 0, liveHlCanvas.width, liveHlCanvas.height)
        livePenCtx.clearRect(0, 0, livePenCanvas.width, livePenCanvas.height)
        liveCountMarkers = []; liveLFLines = []; liveTextLabels = []; undoStack = []
        // A rectangle/polygon still showing its move/resize handles hasn't
        // been baked into liveHlCanvas yet (see bakeActiveRect/bakePolygon)
        // — it lived in this separate state, so Clear used to leave it on
        // screen untouched until you clicked off it first (which bakes it
        // onto the canvas) and pressed Clear a second time. Discarding it
        // here instead of baking it means picking the wrong tool and
        // starting a shape by mistake is a single Clear away from a clean
        // slate, not two actions.
        activeRect = null; rectHandle = null
        activePoly = null; polyDragMode = null; polyVertexIdx = null
        drawActiveRectPreview(); drawActivePolyPreview()
        redrawAll(); updateSF(); updateUnsaved(false)
        try { localStorage.removeItem(`draft_${pageId}`) } catch {}
      })
      footerRef.current.querySelector('#ct-save-btn').addEventListener('click', saveSession)
      footerRef.current.querySelector('#ct-history-btn').addEventListener('click', openHistory)
    }

    // ── TARGET & PROGRESS ─────────────────────────────────────────────────────
    // The daily SF goal is view-only here now — editable only from the
    // Projects page, so it can't be bumped by accident while marking up
    // plans or browsing history. todayTarget is still read from the
    // project's daily_sf_target (see init()) and drives this display.
    function updateProgressBar() {
      const target = todayTarget
      const total  = cachedTodaySF + activeRectSF() + activePolySF()  // all sessions + current unsaved work
      const pct = target > 0 ? Math.min((total / target) * 100, 100) : 0
      if (progressFillRef.current)  { progressFillRef.current.style.width = pct + '%'; progressFillRef.current.classList.toggle('over', total > target && target > 0) }
      if (totalSFsbRef.current)     totalSFsbRef.current.textContent     = Math.round(total).toLocaleString()
      if (targetDisplayRef.current) targetDisplayRef.current.textContent = Math.round(target).toLocaleString()
    }

    // ── HISTORY ───────────────────────────────────────────────────────────────
    function getCurrentDate() {
      return new Date().toLocaleDateString('en-CA')
    }
    // 'YYYY-MM-DD' -> 'M/D' — split rather than `new Date(dateStr)` so this
    // doesn't shift a day depending on the viewer's timezone.
    function formatMD(dateStr) {
      if (!dateStr) return ''
      const parts = dateStr.split('-')
      if (parts.length !== 3) return dateStr
      return parseInt(parts[1], 10) + '/' + parseInt(parts[2], 10)
    }
    function getDayColor(date) {
      const rec = dayRecords.find(r => r.date === date)
      if (rec) return rec.dayColor
      const col = DAY_COLORS[dayColorIdx % DAY_COLORS.length]; dayColorIdx++; return col
    }
    function getDayColorForDate(date) {
      const rec = dayRecords.find(r => r.date === date)
      return rec ? rec.dayColor : activeColor
    }
    // Rebuilds dayRecords from scratch, grouping every session (across every
    // page) by its OWN date — this used to only ever write into TODAY's
    // record and dump every session ever saved into it regardless of what
    // date it actually happened on, which is why every other day showed
    // 0 SF/0% and today showed an absurd total. Existing per-day target
    // overrides and day colors are preserved across the rebuild.
    function saveDayToHistory() {
      const byDate = {}
      pages.forEach(pg => pg.sessions.forEach(s => {
        if (!s.date) return
        if (!byDate[s.date]) byDate[s.date] = []
        byDate[s.date].push({
          name: s.name, color: s.color, sf: s.sf, lf: s.lf || 0,
          count: s.count ?? s.countMarkers?.length ?? 0,
          pageName: pg.name, pageUnit: pg.unitOfMeasure || 'SF',
          time: s.time, crewSize: s.crewSize || 0, hoursWorked: s.hoursWorked || 0,
        })
      }))
      const oldTargets = {}
      dayRecords.forEach(r => { if (r.target) oldTargets[r.date] = r.target })
      const dates = Object.keys(byDate).sort((a, b) => b.localeCompare(a))
      dayRecords = dates.map(date => ({
        date,
        target: oldTargets[date] ?? (date === getCurrentDate() ? todayTarget : 0),
        sessions: byDate[date],
        dayColor: getDayColor(date),
      }))
    }
    function openHistory() {
      saveDayToHistory()
      const now = new Date(); calYear = now.getFullYear(); calMonth = now.getMonth(); calSelectedDate = null
      renderCalendar(); renderCalChart(); renderCalLegend()
      if (histModalRef.current) histModalRef.current.classList.add('open')
    }
    function closeHistory() { if (histModalRef.current) histModalRef.current.classList.remove('open') }
    function calPrevMonth() { calMonth--; if (calMonth < 0) { calMonth = 11; calYear-- }; renderCalendar() }
    function calNextMonth() { calMonth++; if (calMonth > 11) { calMonth = 0; calYear++ }; renderCalendar() }

    function renderCalendar() {
      const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December']
      if (calMonthLblRef.current) calMonthLblRef.current.textContent = MONTHS[calMonth] + ' ' + calYear
      const grid = calGridRef.current; grid.innerHTML = ''
      const firstDay = new Date(calYear, calMonth, 1).getDay()
      const daysInMonth = new Date(calYear, calMonth+1, 0).getDate()
      const daysInPrev  = new Date(calYear, calMonth, 0).getDate()
      for (let i = firstDay-1; i >= 0; i--) grid.appendChild(makeCalCell(daysInPrev-i, calYear, calMonth-1, true))
      for (let d = 1; d <= daysInMonth; d++) grid.appendChild(makeCalCell(d, calYear, calMonth, false))
      const rem = (firstDay + daysInMonth) % 7 === 0 ? 0 : 7 - ((firstDay + daysInMonth) % 7)
      for (let d = 1; d <= rem; d++) grid.appendChild(makeCalCell(d, calYear, calMonth+1, true))
    }
    function makeCalCell(day, year, month, otherMonth) {
      const cell = document.createElement('div')
      cell.className = 'ct-cal-cell' + (otherMonth ? ' other-month' : '')
      const rm = ((month % 12) + 12) % 12
      const ry = year + Math.floor(month / 12)
      const ds = ry + '-' + String(rm+1).padStart(2,'0') + '-' + String(day).padStart(2,'0')
      const rec = dayRecords.find(r => r.date === ds)
      if (ds === getCurrentDate()) cell.classList.add('today')
      if (ds === calSelectedDate) cell.classList.add('selected')
      const numDiv = document.createElement('div'); numDiv.className = 'ct-cal-cell-num'; numDiv.textContent = day
      cell.appendChild(numDiv)
      if (rec?.sessions.length) {
        cell.classList.add('has-data')
        const dot = document.createElement('div'); dot.className = 'ct-cal-cell-dot'
        dot.style.background = rec.dayColor || 'var(--ct-muted)'; cell.appendChild(dot)
      }
      cell.addEventListener('click', () => {
        if (otherMonth) { calYear = ry; calMonth = rm; renderCalendar(); return }
        calSelectedDate = ds; renderCalendar(); renderCalDayPanel(ds, rec)
      })
      return cell
    }
    // A history session's own page can be tracked in any unit (Sheet
    // Settings), and a single day can span pages tracked in different
    // units — these read whichever field that ONE session's own page
    // actually tracks, rather than always assuming SF, so an Each- or
    // LF-only day still shows its real numbers instead of "0 SF".
    function calUnitLabel(u) { return u === 'each' ? 'EA' : (u || 'SF') }
    function calSessionValue(s) {
      const u = s.pageUnit || 'SF'
      return u === 'LF' ? (s.lf || 0) : u === 'each' ? (s.count || 0) : (s.sf || 0)
    }
    // scopeId -> total across every unit present that day — used for the
    // day-panel "amount" line per session and rolled up below for totals.
    function calDayUnitTotals(sessions) {
      const totals = {}
      sessions.forEach(s => {
        const u = s.pageUnit || 'SF'
        totals[u] = (totals[u] || 0) + calSessionValue(s)
      })
      return totals
    }
    function calFormatUnitTotals(totals) {
      const entries = Object.entries(totals).filter(([, v]) => v > 0)
      if (entries.length === 0) return `0 ${calUnitLabel('SF')}`
      return entries.map(([u, v]) => `${Math.round(v).toLocaleString()} ${calUnitLabel(u)}`).join(' · ')
    }
    // SF Target and its progress bar are deliberately not shown/editable
    // here — the goal is only editable on the Projects page now, so it
    // can't get changed by accident while browsing history.
    function renderCalDayPanel(dateStr, rec) {
      const panel = calDayPanelRef.current; panel.innerHTML = ''
      const hdr = document.createElement('div'); hdr.className = 'ct-cal-day-date-hdr'
      hdr.textContent = formatDate(dateStr); panel.appendChild(hdr)
      if (!rec?.sessions.length) {
        const em = document.createElement('div'); em.className = 'ct-cal-day-empty'; em.textContent = 'No sessions recorded this day.'
        panel.appendChild(em); return
      }
      const byPage = {}
      rec.sessions.forEach(s => { if (!byPage[s.pageName]) byPage[s.pageName]=[]; byPage[s.pageName].push(s) })
      Object.entries(byPage).forEach(([pname, sessions]) => {
        const lbl = document.createElement('div')
        lbl.style.cssText='font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:var(--ct-muted);margin:8px 0 4px'
        lbl.textContent = pname; panel.appendChild(lbl)
        sessions.forEach(s => {
          const d = document.createElement('div'); d.className = 'ct-cal-sess-item'
          const amount = `${Math.round(calSessionValue(s)).toLocaleString()} ${calUnitLabel(s.pageUnit)}`
          d.innerHTML = `<div class="ct-cal-sess-dot" style="background:${s.color}"></div><div><div class="ct-cal-sess-name">${s.name}</div><div class="ct-cal-sess-meta">${s.time}</div></div><div class="ct-cal-sess-sf">${amount}</div>`
          panel.appendChild(d)
        })
      })
      const tot = document.createElement('div')
      tot.style.cssText='margin-top:10px;padding-top:8px;border-top:1px solid var(--ct-border);display:flex;justify-content:space-between;'
      const totLabel = calFormatUnitTotals(calDayUnitTotals(rec.sessions))
      tot.innerHTML = `<span style="font-size:10px;color:var(--ct-muted);font-weight:700;text-transform:uppercase;letter-spacing:1px">Total</span><span style="font-size:16px;font-weight:800;color:var(--ct-accent)">${totLabel}</span>`
      panel.appendChild(tot)
    }
    function renderCalChart() {
      const wrapEl = calBarsRef.current; wrapEl.innerHTML = ''
      const days = dayRecords.slice(0,30).reverse()
      if (!days.length) { wrapEl.innerHTML = '<div style="font-size:11px;color:var(--ct-muted)">No history yet</div>'; return }
      const dayTotal = h => h.sessions.reduce((a,s)=>a+calSessionValue(s),0)
      const maxVal = Math.max(...days.map(dayTotal),1)
      days.forEach(h => {
        const v = dayTotal(h)
        const bw = document.createElement('div'); bw.className = 'ct-cal-bar-wrap'
        const bar = document.createElement('div'); bar.className = 'ct-cal-bar'
        bar.style.cssText = `height:${Math.max((v/maxVal)*92,2)}%;background:${h.dayColor||'#60a5fa'};`
        bar.title = formatDate(h.date)+': '+calFormatUnitTotals(calDayUnitTotals(h.sessions))
        bar.addEventListener('click', ()=>{ calSelectedDate=h.date; renderCalendar(); renderCalDayPanel(h.date,h) })
        const lbl = document.createElement('div'); lbl.className = 'ct-cal-bar-lbl'; lbl.textContent = h.date.slice(5)
        bw.append(bar,lbl); wrapEl.appendChild(bw)
      })
    }
    function renderCalLegend() {
      const el = calLegendRef.current; el.innerHTML = ''
      if (!dayRecords.length) { el.innerHTML = '<div style="font-size:12px;color:var(--ct-muted)">No days recorded yet</div>'; return }
      dayRecords.forEach(h => {
        const v   = h.sessions.reduce((a,s)=>a+calSessionValue(s),0)
        const pct = h.target>0 ? Math.round((v/h.target)*100) : null
        const d   = document.createElement('div'); d.className = 'ct-cal-legend-item'
        d.innerHTML = `<div class="ct-cal-legend-swatch" style="background:${h.dayColor||'var(--ct-muted)'}"></div><div class="ct-cal-legend-date">${formatDate(h.date)}</div><div class="ct-cal-legend-sf" style="color:${h.dayColor||'var(--ct-accent)'}">${calFormatUnitTotals(calDayUnitTotals(h.sessions))}</div>${pct!==null?`<div class="ct-cal-legend-pct" style="background:${pct>=100?'rgba(74,222,128,0.15)':'rgba(250,204,21,0.15)'};color:${pct>=100?'var(--ct-accent)':'#facc15'}">${pct}%</div>`:''}`
        d.addEventListener('click', ()=>{ calSelectedDate=h.date; renderCalendar(); renderCalDayPanel(h.date,h) })
        el.appendChild(d)
      })
    }
    function formatDate(ds) {
      return new Date(ds+'T00:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})
    }
    // mm/dd/yyyy, used only by the Sheet Report (rows + range label) — the
    // calendar/history UI elsewhere keeps formatDate's "Sep 14, 2026" style.
    function formatReportDate(ds) {
      const d = new Date(ds+'T00:00:00')
      const dd = String(d.getDate()).padStart(2, '0')
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      return `${mm}/${dd}/${d.getFullYear()}`
    }

    // ── SHEET REPORT ─────────────────────────────────────────────────────────
    // Scoped to the sheet currently open (activePage), not every page in the
    // project — a day, a date range, or all time, with a checkbox per
    // matching session so a single day can still be narrowed down to just
    // one session. Renders INTO an in-app overlay (with its own Close
    // button) rather than window.open()-ing a separate tab/window — on an
    // installed-to-homescreen iPad PWA, window.open() either fails or just
    // navigates the single PWA window away from the app with no visible
    // browser chrome to get back with, leaving the user stranded on the
    // report with no way back. Printing is handled separately, via a
    // hidden iframe — see printDailyReportPDF() below.
    let reportScope = 'day'    // 'day' | 'range' | 'all'
    let lastReportData = null  // shared between the on-screen view and Print

    // ── SHEET REPORT: snapshot pan/zoom ────────────────────────────────────
    // "Print to what you're viewing" — the on-screen snapshot preview can be
    // zoomed/panned like a photo viewer, and printDailyReportPDF below crops
    // the embedded floor-plan image to match whatever's visible here instead
    // of always embedding the whole sheet. Plain closure state rather than
    // React state, same as everything else in this file — these are read
    // and written from plain DOM event listeners wired up in
    // renderSheetReport, not from JSX.
    const REPORT_SNAP_MAX_ZOOM = 6
    let reportSnapImgW = 0, reportSnapImgH = 0   // natural pixel size of the current snapshot
    let reportSnapViewportW = 0                  // on-screen viewport width in CSS px (the "fit whole sheet" width)
    let reportSnapZoom = 1
    let reportSnapCropX = 0, reportSnapCropY = 0 // top-left of the visible region, in the SNAPSHOT's own natural pixels
    // Keyed by pointerId so one-finger drag-to-pan and two-finger
    // pinch-to-zoom share the same down/move/up plumbing — the size of
    // this map (1 vs 2 active touches) is what picks which gesture a given
    // move event means, matching how every native photo viewer behaves.
    let reportSnapPointers = new Map()
    let reportSnapDragStartX = 0, reportSnapDragStartY = 0
    let reportSnapDragStartCropX = 0, reportSnapDragStartCropY = 0
    let reportSnapPinchStartDist = 0
    let reportSnapPinchStartZoom = 1
    let reportSnapPinchAnchorNatX = 0, reportSnapPinchAnchorNatY = 0 // natural-image point held fixed under the pinch midpoint

    // Keeps the visible region inside the snapshot's own bounds — called
    // after any zoom or pan change, since both can push the crop rect
    // outside what the image actually has (zooming out shrinks it back
    // below the previous pan offset; panning can overshoot an edge).
    function clampReportSnapCrop() {
      const cropW = reportSnapImgW / reportSnapZoom
      const cropH = reportSnapImgH / reportSnapZoom
      reportSnapCropX = Math.min(Math.max(reportSnapCropX, 0), Math.max(0, reportSnapImgW - cropW))
      reportSnapCropY = Math.min(Math.max(reportSnapCropY, 0), Math.max(0, reportSnapImgH - cropH))
    }
    // Absolute-positions the <img> inside its overflow:hidden viewport so it
    // shows exactly the reportSnapCropX/Y..+cropW/H region of the snapshot,
    // stretched to fill the viewport — a crop-and-zoom rather than a CSS
    // transform, so the math stays in one unit (CSS px per natural px, `s`)
    // instead of juggling transform-origin.
    function applyReportSnapTransform() {
      const img = reportBodyRef.current?.querySelector('.ct-rep-snap-img')
      if (!img || !reportSnapImgW) return
      const s = (reportSnapViewportW / reportSnapImgW) * reportSnapZoom
      img.style.width = (reportSnapImgW * s) + 'px'
      img.style.height = (reportSnapImgH * s) + 'px'
      img.style.left = (-reportSnapCropX * s) + 'px'
      img.style.top = (-reportSnapCropY * s) + 'px'
    }
    function setReportSnapZoom(z) {
      reportSnapZoom = Math.min(Math.max(z, 1), REPORT_SNAP_MAX_ZOOM)
      clampReportSnapCrop()
      applyReportSnapTransform()
    }
    function resetReportSnapView() {
      reportSnapZoom = 1
      reportSnapCropX = 0; reportSnapCropY = 0
      applyReportSnapTransform()
    }
    // Re-anchors whichever gesture is now active against the CURRENT set of
    // pointers — called on every pointerdown/up, since a finger joining or
    // leaving changes which gesture a subsequent move means, and resuming
    // from stale start coordinates would jump the image.
    function reportSnapRebaseGesture(viewport) {
      const pts = [...reportSnapPointers.values()]
      if (pts.length === 1) {
        reportSnapDragStartX = pts[0].x; reportSnapDragStartY = pts[0].y
        reportSnapDragStartCropX = reportSnapCropX; reportSnapDragStartCropY = reportSnapCropY
      } else if (pts.length >= 2) {
        const dx = pts[1].x - pts[0].x, dy = pts[1].y - pts[0].y
        reportSnapPinchStartDist = Math.hypot(dx, dy) || 1
        reportSnapPinchStartZoom = reportSnapZoom
        const rect = viewport.getBoundingClientRect()
        const midX = (pts[0].x + pts[1].x) / 2 - rect.left
        const midY = (pts[0].y + pts[1].y) / 2 - rect.top
        const s = (reportSnapViewportW / reportSnapImgW) * reportSnapZoom
        reportSnapPinchAnchorNatX = reportSnapCropX + midX / s
        reportSnapPinchAnchorNatY = reportSnapCropY + midY / s
      }
    }
    function onReportSnapPointerDown(e) {
      const viewport = e.currentTarget
      reportSnapPointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      viewport.classList.add('dragging')
      viewport.setPointerCapture?.(e.pointerId)
      reportSnapRebaseGesture(viewport)
    }
    function onReportSnapPointerMove(e) {
      if (!reportSnapPointers.has(e.pointerId)) return
      const viewport = e.currentTarget
      reportSnapPointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const pts = [...reportSnapPointers.values()]
      if (pts.length >= 2) {
        // Pinch — zoom from the two touches' distance, anchored so the
        // natural-image point that was under their midpoint when the
        // pinch started stays under wherever that midpoint is now (also
        // picks up a two-finger drag "for free", since the midpoint moving
        // shifts the anchor along with it).
        const dx = pts[1].x - pts[0].x, dy = pts[1].y - pts[0].y
        const dist = Math.hypot(dx, dy) || 1
        reportSnapZoom = Math.min(Math.max(reportSnapPinchStartZoom * (dist / reportSnapPinchStartDist), 1), REPORT_SNAP_MAX_ZOOM)
        const rect = viewport.getBoundingClientRect()
        const midX = (pts[0].x + pts[1].x) / 2 - rect.left
        const midY = (pts[0].y + pts[1].y) / 2 - rect.top
        const s = (reportSnapViewportW / reportSnapImgW) * reportSnapZoom
        reportSnapCropX = reportSnapPinchAnchorNatX - midX / s
        reportSnapCropY = reportSnapPinchAnchorNatY - midY / s
      } else if (reportSnapZoom > 1) {
        const s = (reportSnapViewportW / reportSnapImgW) * reportSnapZoom
        reportSnapCropX = reportSnapDragStartCropX - (pts[0].x - reportSnapDragStartX) / s
        reportSnapCropY = reportSnapDragStartCropY - (pts[0].y - reportSnapDragStartY) / s
      }
      clampReportSnapCrop()
      applyReportSnapTransform()
    }
    function onReportSnapPointerUp(e) {
      const viewport = e.currentTarget
      reportSnapPointers.delete(e.pointerId)
      if (reportSnapPointers.size === 0) viewport.classList.remove('dragging')
      else reportSnapRebaseGesture(viewport) // one finger lifted off a pinch — resume as a plain drag from here
    }
    function onReportSnapWheel(e) {
      e.preventDefault()
      setReportSnapZoom(reportSnapZoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15))
    }
    // Crops the snapshot to the currently-visible region for printing — a
    // fresh canvas read of the actual image data, not just a CSS-level
    // effect, so printDailyReportPDF gets real cropped pixels to embed.
    // Resolves the ORIGINAL uncropped snapshot untouched when the view is
    // still at its default fit (zoom 1), so an un-zoomed report prints
    // exactly as it always has.
    function cropReportSnapshotForPrint(snapshotDataUrl) {
      return new Promise(resolve => {
        if (reportSnapZoom <= 1 || !reportSnapImgW) { resolve(snapshotDataUrl); return }
        const img = new Image()
        img.onload = () => {
          const cropW = Math.round(reportSnapImgW / reportSnapZoom)
          const cropH = Math.round(reportSnapImgH / reportSnapZoom)
          const c = document.createElement('canvas')
          c.width = cropW; c.height = cropH
          c.getContext('2d').drawImage(img, reportSnapCropX, reportSnapCropY, cropW, cropH, 0, 0, cropW, cropH)
          resolve(c.toDataURL('image/jpeg', SNAPSHOT_JPEG_QUALITY))
        }
        img.onerror = () => resolve(snapshotDataUrl)
        img.src = snapshotDataUrl
      })
    }

    // Survives the navigation printDailyReportPDF triggers (see its own
    // comment) — persisted right before that navigation, restored back
    // open on the next mount below, zoom/pan included, so "hit back after
    // Print/Save as PDF, the sheet report is still there to tweak the zoom
    // and look again" is something this app actively restores rather than
    // something left to the browser's bfcache to maybe get right.
    // Self-contained (the restored report doesn't need activePage/sessions
    // to have loaded first), and sessionStorage rather than localStorage —
    // this should only ever come back for the tab that just navigated away
    // and returned, not resurrect a stale report in some unrelated later
    // visit to this sheet.
    const REPORT_RETURN_KEY = `ct_report_return_${pageId}`
    function persistReportForReturn() {
      if (!lastReportData) return
      try {
        sessionStorage.setItem(REPORT_RETURN_KEY, JSON.stringify({
          report: lastReportData,
          zoom: reportSnapZoom, cropX: reportSnapCropX, cropY: reportSnapCropY,
        }))
      } catch (e) {
        // Quota exceeded (a big snapshot/many photos) or sessionStorage
        // unavailable — losing the restore-on-return is a worse UX, not a
        // worse Print, so this never blocks the actual save below.
        console.warn('[Canvas] Could not persist the report for return-from-print:', e)
      }
    }
    function restoreReportIfReturning() {
      let saved
      try {
        const raw = sessionStorage.getItem(REPORT_RETURN_KEY)
        if (!raw) return
        sessionStorage.removeItem(REPORT_RETURN_KEY) // one-time — an ordinary reload/revisit shouldn't keep reopening this
        saved = JSON.parse(raw)
      } catch (e) {
        console.warn('[Canvas] Could not restore the report after returning from print:', e)
        return
      }
      if (!saved?.report) return
      lastReportData = saved.report
      renderSheetReport({ restoreZoom: { zoom: saved.zoom, cropX: saved.cropX, cropY: saved.cropY } })
      if (reportModalRef.current) reportModalRef.current.classList.add('open')
    }
    restoreReportIfReturning()

    function openReportSetup() {
      if (!activePage) return
      reportScope = 'day'
      const today = getCurrentDate()
      if (reportDayInputRef.current)   reportDayInputRef.current.value   = calSelectedDate || today
      if (reportStartInputRef.current) reportStartInputRef.current.value = calSelectedDate || today
      if (reportEndInputRef.current)   reportEndInputRef.current.value   = today
      syncReportScopeUI()
      renderReportSessionList()
      if (reportSetupModalRef.current) reportSetupModalRef.current.classList.add('open')
    }
    function closeReportSetup() {
      if (reportSetupModalRef.current) reportSetupModalRef.current.classList.remove('open')
    }
    function setReportScope(scope) {
      reportScope = scope
      syncReportScopeUI()
      renderReportSessionList()
    }
    function syncReportScopeUI() {
      if (reportScopeDayBtnRef.current)   reportScopeDayBtnRef.current.classList.toggle('sel', reportScope === 'day')
      if (reportScopeRangeBtnRef.current) reportScopeRangeBtnRef.current.classList.toggle('sel', reportScope === 'range')
      if (reportScopeAllBtnRef.current)   reportScopeAllBtnRef.current.classList.toggle('sel', reportScope === 'all')
      if (reportDayFieldRef.current)   reportDayFieldRef.current.style.display   = reportScope === 'day'   ? '' : 'none'
      if (reportRangeFieldRef.current) reportRangeFieldRef.current.style.display = reportScope === 'range' ? '' : 'none'
    }
    // [start, end] inclusive, both null for 'all' (no date filtering at all).
    function getReportDateBounds() {
      if (reportScope === 'day') {
        const d = reportDayInputRef.current?.value || getCurrentDate()
        return [d, d]
      }
      if (reportScope === 'range') {
        const s = reportStartInputRef.current?.value || getCurrentDate()
        const e = reportEndInputRef.current?.value || getCurrentDate()
        return s <= e ? [s, e] : [e, s]
      }
      return [null, null]
    }
    function renderReportSessionList() {
      const list = reportSessionListRef.current
      if (!list || !activePage) return
      list.innerHTML = ''
      const [start, end] = getReportDateBounds()
      const matches = activePage.sessions
        .filter(s => !start || (s.date >= start && s.date <= end))
        .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')))
      if (!matches.length) {
        list.innerHTML = '<div style="font-size:12px;color:var(--ct-muted);padding:4px 0 8px">No sessions in this range.</div>'
        return
      }
      matches.forEach(s => {
        const row = document.createElement('label')
        row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 0;font-size:12px;cursor:pointer;'
        const cb = document.createElement('input')
        cb.type = 'checkbox'; cb.checked = true; cb.value = s.id
        const dot = document.createElement('span')
        dot.style.cssText = `width:9px;height:9px;border-radius:3px;background:${s.color || '#4ade80'};flex-shrink:0;`
        const txt = document.createElement('span')
        txt.style.cssText = 'flex:1;color:var(--ct-text);'
        txt.textContent = `${s.name} — ${formatDate(s.date)}${s.time ? ' · ' + s.time : ''}`
        const amt = document.createElement('span')
        amt.style.cssText = 'color:var(--ct-muted);'
        amt.textContent = s.sf > 0 ? Math.round(s.sf).toLocaleString() + ' SF' : (s.lf ? Math.round(s.lf).toLocaleString() + ' LF' : '')
        row.append(cb, dot, txt, amt)
        list.appendChild(row)
      })
    }
    // Builds a flat drawable image for a tiled page's report snapshot, since
    // activePage.image there is just a {width,height} placeholder — OSD owns
    // the actual pixels, split across a tile pyramid, and none of it is real
    // <img>/<canvas> data we could draw from directly. Screenshotting OSD's
    // own canvas was considered and rejected: this OSD version defaults to a
    // WebGL drawer, which can require preserveDrawingBuffer and can taint the
    // canvas on read-back depending on the tile source's CORS behavior.
    //
    // This used to re-render the ORIGINAL floor plan file via pdf.js, straight
    // from its source URL — independent of the tile pyramid entirely. That
    // re-triggered the exact same pdf.js hang tileGenerator.js's own fixes
    // were built for (see its comments), except with no timeout, no chunking,
    // and no server-side fallback at all: a tiled page whose source PDF had
    // needed the server-side (mupdf) path to tile in the first place would
    // hang indefinitely generating a report, every single time. Stitching
    // from the already-generated tile pyramid instead (same technique
    // offlineCache.js's stitchTilesToImage already uses, and already proven
    // reliable there) means this never touches pdf.js, or the original file,
    // or cares which path (client or server) produced the tiles.
    async function renderFloorPlanBase(tileMeta, targetW, targetH) {
      const blob = await stitchTilesToImage(tileMeta)
      if (!blob) throw new Error('Could not build a floor plan image from the tile pyramid for the report.')
      const url = URL.createObjectURL(blob)
      try {
        const img = new Image()
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url })
        const c = document.createElement('canvas')
        c.width = targetW; c.height = targetH
        c.getContext('2d').drawImage(img, 0, 0, targetW, targetH)
        return c
      } finally {
        URL.revokeObjectURL(url)
      }
    }
    // Composites just the given sessions onto the sheet's base image —
    // 30%-alpha highlight, full-opacity pen, so a report scoped to one
    // session only shows that session's markup, not everyone else's.
    //
    // Rendered at a capped resolution and exported as JPEG rather than at
    // the sheet's full native pixel size as a lossless PNG — the PDF only
    // ever displays this at up to ~7in wide (see the addImage call below),
    // so a multi-thousand-pixel scan embedded at full resolution was pure
    // waste, and PNG compresses high-entropy markup-over-scan content far
    // worse than JPEG does. This is what was driving reports up toward
    // ~18MB before this cap existed — too big to email without the sender
    // manually downsizing it first.
    //
    // 3000 (~430 DPI at that 7in width), not the original 1800 (~250 DPI) —
    // confirmed on a real report that 1800 read as visibly soft once
    // printed, especially small room/dimension text on a dense sheet.
    // This also sets the ceiling for how sharp a zoomed-in crop can look
    // (see cropReportSnapshotForPrint): that crops pixels out of THIS
    // already-capped image rather than re-rendering from the sheet's true
    // full-resolution source, so a region zoomed into 2-3x only still looks
    // sharp because there's meaningfully more detail in the base image to
    // begin with now. JPEG still compresses a mostly-white scan-plus-lines
    // image like this well enough that the size cost of the jump is modest
    // — nowhere near what was actually driving file size up (see
    // shrinkPhotoDataUrl's own comment, the real culprit).
    const SNAPSHOT_MAX_DIM = 3000
    const SNAPSHOT_JPEG_QUALITY = 0.85

    async function buildSheetSnapshot(sessions) {
      const srcW = activePage?.image?.width, srcH = activePage?.image?.height
      if (!srcW || !srcH) return null
      const scale = Math.min(1, SNAPSHOT_MAX_DIM / Math.max(srcW, srcH))
      const w = Math.round(srcW * scale), h = Math.round(srcH * scale)

      let base
      if (activePage.tileMeta) {
        try {
          base = await renderFloorPlanBase(activePage.tileMeta, w, h)
        } catch (e) {
          console.warn('[Canvas] Snapshot base render failed for tiled page:', e)
          return null
        }
      } else {
        base = activePage.image
      }
      const exp = document.createElement('canvas')
      exp.width = w; exp.height = h
      const ec = exp.getContext('2d')
      if (!ec) return null
      ec.drawImage(base, 0, 0, w, h)
      ec.globalAlpha = 0.3
      sessions.forEach(s => { if (s.hlCanvas) ec.drawImage(s.hlCanvas, 0, 0, s.hlCanvas.width, s.hlCanvas.height, 0, 0, w, h) })
      ec.globalAlpha = 1
      sessions.forEach(s => { if (s.penCanvas) ec.drawImage(s.penCanvas, 0, 0, s.penCanvas.width, s.penCanvas.height, 0, 0, w, h) })

      // Count markers — unlike highlight/pen, these aren't baked into a
      // per-session canvas, so they're drawn fresh here: same circle +
      // number look as the live Count tool (drawMarkersLayer), just scaled
      // down to this export's (possibly capped) resolution rather than the
      // sheet's full native size, same as everything else in this snapshot.
      const r = Math.max(14, Math.min(w, h) * 0.012)
      sessions.forEach(s => {
        (s.countMarkers || []).forEach(m => {
          const x = m.x * scale, y = m.y * scale
          ec.save()
          ec.shadowColor = 'rgba(0,0,0,0.5)'
          ec.shadowBlur = r * 0.3
          ec.beginPath()
          ec.arc(x, y, r, 0, Math.PI * 2)
          ec.fillStyle = m.color || '#4ade80'
          ec.fill()
          ec.strokeStyle = '#fff'
          ec.lineWidth = Math.max(2, r * 0.15)
          ec.shadowBlur = 0
          ec.stroke()
          ec.font = `bold ${Math.max(9, r * 0.85)}px system-ui,sans-serif`
          ec.textAlign = 'center'
          ec.textBaseline = 'middle'
          ec.fillStyle = '#fff'
          ec.fillText(String(m.num), x, y)
          ec.restore()
        })
      })

      // Text labels — same draw as the live canvas's own committed-label
      // rendering (drawMarkersLayer), just driven by this export's flat
      // `scale` factor instead of the live view's zoom/pan, and rotated the
      // same rotate-the-canvas-around-center way for a box that's been
      // turned with the Text tool's rotate handle.
      sessions.forEach(s => {
        (s.textLabels || []).forEach(t => {
          const sx = t.minX * scale, sy = t.minY * scale
          const boxW = (t.maxX - t.minX) * scale, boxH = (t.maxY - t.minY) * scale
          const fontPx = Math.max(8, (t.fontSize || 24) * scale)
          ec.save()
          if (t.rotation) {
            const cx = (t.minX + t.maxX) / 2 * scale, cy = (t.minY + t.maxY) / 2 * scale
            ec.translate(cx, cy)
            ec.rotate(t.rotation)
            ec.translate(-cx, -cy)
          }
          ec.font = `bold ${fontPx}px system-ui,sans-serif`
          ec.textAlign = 'left'
          ec.textBaseline = 'top'
          ec.fillStyle = t.color || '#000000'
          const lines = wrapTextLines(ec, t.text, Math.max(10, boxW))
          const lineH = fontPx * 1.2
          lines.forEach((line, i) => {
            if (i * lineH > boxH) return // clip to the box's height, same as the live view
            ec.fillText(line, sx, sy + i * lineH)
          })
          ec.restore()
        })
      })

      return exp.toDataURL('image/jpeg', SNAPSHOT_JPEG_QUALITY)
    }
    async function generateSheetReport() {
      if (!activePage) return
      const list = reportSessionListRef.current
      const checkedIds = list
        ? Array.from(list.querySelectorAll('input[type=checkbox]:checked')).map(cb => Number(cb.value))
        : []
      const included = activePage.sessions
        .filter(s => checkedIds.includes(s.id))
        .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')))
      if (!included.length) { alert('Select at least one session to include in the report.'); return }

      const genBtn = reportGenerateBtnRef.current
      if (genBtn) { genBtn.textContent = 'Generating…'; genBtn.style.pointerEvents = 'none'; genBtn.style.opacity = '0.6' }

      const [start, end] = getReportDateBounds()
      const range = reportScope === 'day' ? formatReportDate(start)
        : reportScope === 'range' ? `${formatReportDate(start)} – ${formatReportDate(end)}`
        : 'All Time'
      const snapshot = await buildSheetSnapshot(included)

      // Man-hours is per-session crew×(hours - lunch break), summed — not a
      // plain sum of each session's crew or hours (dropped from the Total
      // row entirely; neither means anything added straight across
      // sessions once crew size or duration vary). The lunch break (Scope
      // Settings, minutes/crew member) comes off each session's hours
      // before multiplying by crew — a session logged as "10 people, 10
      // hours" with a 30-minute lunch nets 10 x 9.5 = 95 man-hours, not
      // 100. Sessions keep their raw crew/hours exactly as entered; only
      // this derived figure (and what it feeds — Total Hours, SF/Man-Hour)
      // reflects the deduction.
      const lunchHours = lunchBreakMinutes / 60
      // An explicit Total Hours override (set when the crew x hours math
      // doesn't fit reality — e.g. someone left early) is used as-is here:
      // it's the person directly asserting the real total, not something to
      // apply the lunch deduction to on top of.
      const sessionManHours = s => (s.totalHours != null ? s.totalHours : (s.crewSize || 0) * Math.max(0, (s.hoursWorked || 0) - lunchHours))
      const totalManHours = included.reduce((a, s) => a + sessionManHours(s), 0)

      // Resolved to signed URLs once, here, rather than by whatever later
      // renders them — the report modal and its PDF export both read
      // straight off lastReportData.photos[].url without re-resolving, and
      // an 8-hour TTL comfortably outlasts how long a report modal stays
      // open before someone exports it.
      const photoEntries = included.flatMap(s => (s.photos || []).map(storedPath => ({ storedPath, color: s.color || '#4ade80', name: s.name })))
      // Positional Promise.all, not the resolveStorageUrls batch helper —
      // this needs each result to line up with its own color/name, and
      // that helper drops failed entries rather than preserving position.
      const resolvedPhotoUrls = await Promise.all(photoEntries.map(p => resolveStorageUrl(p.storedPath)))
      const photos = photoEntries
        .map((p, i) => ({ url: resolvedPhotoUrls[i], color: p.color, name: p.name }))
        .filter(p => p.url)

      lastReportData = {
        sheetName: activePage.name,
        // label is the project (job) this scope lives under — falls back to
        // the scope's own name if the job fetch didn't come back with one
        // (e.g. the offline cache, which doesn't store the parent job's
        // name), so the title's first half is never blank.
        label: jobName || projectName || 'Project',
        scopeLabel: projectDescription || projectName || 'Scope',
        range,
        generated: new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
        // Same figure as the header's own blue "% of target" stat (see
        // updateSFDisplay) — the sheet's overall completion as of right
        // now, independent of which sessions this particular report
        // happens to include (a single-day report shouldn't claim the
        // sheet is only as complete as that one day's work).
        percentComplete: totalBuildingSF > 0 ? Math.round((cachedTotalSF / totalBuildingSF) * 100) : null,
        snapshot,
        logoUrl: orgLogoUrl,
        rows: included.map(s => ({
          date: formatReportDate(s.date), name: s.name, color: s.color,
          sf: s.sf, lf: s.lf || 0, count: s.count ?? s.countMarkers?.length ?? 0,
          crew: s.crewSize || 0, hours: s.hoursWorked || 0,
          manHours: sessionManHours(s),
          // Only set when this page actually has tags attached — an
          // untagged page's report stays exactly the flat list it always
          // was, no grouping/subtotals. A tagged page's own untagged
          // sessions still land in their own "Uncategorized" group rather
          // than silently vanishing from the breakdown.
          category: pageTags.length ? (pageTags.find(t => t.id === s.tagId)?.name || 'Uncategorized') : null,
          categoryColor: pageTags.length ? categoryColor(s.tagId) : null,
        })),
        lunchBreakMinutes,
        // Already resolved to signed URLs above — this was previously
        // re-derived here from the raw (unresolved) Storage paths instead
        // of referencing that result, silently shadowing it and leaving
        // every report photo pointing at a bare path instead of a usable
        // URL.
        photos,
        totalManHours,
        // Only the unit(s) actually present get a column/rate — a sheet
        // tracked purely in 'each' shouldn't show an all-zero SF/LF column,
        // and a normally-SF sheet that also picked up some LF tool use
        // (e.g. corridor footage on an otherwise-SF floor) should show
        // both. The sheet's own declared unit (Sheet Settings) always
        // shows even if every included session happens to total zero in
        // it — it's still what's being tracked here.
        units: (() => {
          const uom = activePage.unitOfMeasure || 'SF'
          const rowsForTotals = included.map(s => ({
            sf: s.sf, lf: s.lf || 0, count: s.count ?? s.countMarkers?.length ?? 0,
          }))
          const days = new Set(included.map(s => s.date)).size
          const perManHour = v => totalManHours > 0 ? v / totalManHours : null
          const perDay = v => days > 0 ? v / days : null
          const defs = [
            { key: 'sf', label: 'SF', show: uom === 'SF' || rowsForTotals.some(r => r.sf > 0) },
            { key: 'lf', label: 'LF', show: uom === 'LF' || rowsForTotals.some(r => r.lf > 0) },
            { key: 'count', label: 'EA', show: uom === 'each' || rowsForTotals.some(r => r.count > 0) },
          ]
          return defs.filter(d => d.show).map(d => {
            const total = rowsForTotals.reduce((a, r) => a + r[d.key], 0)
            return { key: d.key, label: d.label, total, perManHour: perManHour(total), perDay: perDay(total) }
          })
        })(),
      }
      if (genBtn) { genBtn.textContent = 'Generate Report'; genBtn.style.pointerEvents = ''; genBtn.style.opacity = '' }
      renderSheetReport()
      closeReportSetup()
      if (reportModalRef.current) reportModalRef.current.classList.add('open')
    }
    function reportRowHtml(r, data, numClass) {
      return `
        <tr>
          <td>${r.date}</td>
          <td><span style="display:inline-block;width:9px;height:9px;border-radius:3px;background:${r.color || '#4ade80'};margin-right:6px;vertical-align:middle;"></span>${r.name}</td>
          ${data.units.map(u => `<td class="${numClass}">${r[u.key] ? Math.round(r[u.key]).toLocaleString() : '–'}</td>`).join('')}
          <td class="${numClass}">${r.crew || '–'}</td>
          <td class="${numClass}">${r.hours ? r.hours.toFixed(1) : '–'}</td>
          <td class="${numClass}">${r.manHours ? r.manHours.toFixed(1) : '–'}</td>
        </tr>`
    }
    // Sessions grouped by category (Sheet Settings tags), in first-seen
    // order, with per-group totals — null when the page has no tags at
    // all (every row's category is then unset), so an untagged page's
    // report keeps rendering as one flat list via reportRowsHtml's own
    // fallback below, unchanged from before categories existed.
    function groupReportRowsByCategory(data) {
      if (!data.rows.some(r => r.category)) return null
      const order = []
      const byCat = new Map()
      data.rows.forEach(r => {
        const key = r.category
        if (!byCat.has(key)) { byCat.set(key, { category: key, color: r.categoryColor, rows: [] }); order.push(key) }
        byCat.get(key).rows.push(r)
      })
      return order.map(key => {
        const g = byCat.get(key)
        const totals = {}
        data.units.forEach(u => { totals[u.key] = g.rows.reduce((a, r) => a + (r[u.key] || 0), 0) })
        totals.manHours = g.rows.reduce((a, r) => a + (r.manHours || 0), 0)
        return { ...g, totals }
      })
    }
    function reportSubtotalRowHtml(g, data, numClass) {
      // Same bold/border-top treatment as .ct-rep-table tfoot td (the
      // overall Total row) — applied per-cell rather than on the <tr>,
      // matching that rule exactly rather than relying on browsers to
      // render a border on the row element itself.
      const cellStyle = 'font-weight:700;border-top:2px solid var(--ct-border);'
      return `
        <tr>
          <td colspan="2" style="${cellStyle}">
            <span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${g.color || '#9ca3af'};margin-right:6px;vertical-align:middle;"></span>
            ${g.category} — Subtotal
          </td>
          ${data.units.map(u => `<td class="${numClass}" style="${cellStyle}">${Math.round(g.totals[u.key]).toLocaleString()}</td>`).join('')}
          <td class="${numClass}" style="${cellStyle}"></td>
          <td class="${numClass}" style="${cellStyle}"></td>
          <td class="${numClass}" style="${cellStyle}">${g.totals.manHours.toFixed(1)}</td>
        </tr>`
    }
    function reportRowsHtml(data, numClass) {
      const groups = groupReportRowsByCategory(data)
      if (!groups) return data.rows.map(r => reportRowHtml(r, data, numClass)).join('')
      return groups.map(g =>
        g.rows.map(r => reportRowHtml(r, data, numClass)).join('') + reportSubtotalRowHtml(g, data, numClass)
      ).join('')
    }
    // Shared by the on-screen view and the printable version. One
    // Man-Hour/Day segment per unit actually shown (see `units` in
    // generateSheetReport) — a sheet tracked only in 'each' reads "Each /
    // Man-Hour: X • Each / Day: Y" instead of a meaningless SF rate.
    function reportRatesHtml(data, cls) {
      const rate = v => v != null ? v.toLocaleString(undefined, { maximumFractionDigits: 1 }) : '–'
      const lunchNote = data.lunchBreakMinutes > 0
        ? ` &nbsp;&nbsp;•&nbsp;&nbsp; <span style="opacity:0.7;">${data.lunchBreakMinutes}-minute lunch/person deducted from man-hours</span>`
        : ''
      const segs = data.units.map(u =>
        `${u.label} / Man-Hour: <strong>${rate(u.perManHour)}</strong> &nbsp;&nbsp;•&nbsp;&nbsp; ${u.label} / Day: <strong>${rate(u.perDay)}</strong>`
      ).join(' &nbsp;&nbsp;•&nbsp;&nbsp; ')
      return `<div class="${cls}">${segs}${lunchNote}</div>`
    }
    // Each photo's border is tinted with its own session's color, same
    // color used for that session's dot/snapshot markup, so it's still
    // clear which session a photo belongs to once they're all together.
    function reportPhotosHtml(data, gridCls, itemCls) {
      if (!data.photos?.length) return ''
      const items = data.photos.map(p => `
        <img class="${itemCls}" src="${p.url}" alt="${p.name}" title="${p.name}" style="border-color:${p.color};" />`).join('')
      return `<div class="${gridCls}">${items}</div>`
    }
    // opts.restoreZoom ({zoom, cropX, cropY}), when given, applies that
    // saved view instead of resetting to the default fit — used by
    // restoreReportIfReturning above when reopening a report that was open
    // right before Print/Save as PDF navigated away.
    function renderSheetReport(opts = {}) {
      const data = lastReportData
      if (!data) return
      const rows = reportRowsHtml(data, 'ct-rep-num')
      // Same allocation as before (Date 13%, first unit 11%, Crew/Hours
      // 8% each, Total Hours 17%) just spread across however many unit
      // columns are actually shown — Session picks up whatever's freed by
      // a column that got dropped.
      const unitColsHtml = data.units.map((u, i) => `<col style="width:${i === 0 ? 11 : 8}%">`).join('')
      const sessionPct = data.units.length <= 1 ? 41 : data.units.length === 2 ? 33 : 25
      const unitHeadHtml = data.units.map(u => `<th class="ct-rep-num">${u.label}</th>`).join('')
      const unitFootHtml = data.units.map(u => `<td class="ct-rep-num">${u.total ? Math.round(u.total).toLocaleString() : '–'}</td>`).join('')
      const html = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;">
          <div>
            <div class="ct-rep-title">${data.label} — <span class="ct-rep-title-scope">${data.scopeLabel}</span></div>
            <div class="ct-rep-desc">${data.sheetName}${data.percentComplete != null ? ` <span class="ct-rep-pct">— ${data.percentComplete}% Complete</span>` : ''}</div>
            <div class="ct-rep-sub">Production Tracking Report &nbsp;•&nbsp; ${data.range} &nbsp;•&nbsp; Generated ${data.generated}</div>
          </div>
          ${data.logoUrl ? `<img src="${data.logoUrl}" alt="Company logo" style="max-height:120px;max-width:120px;object-fit:contain;flex-shrink:0;" />` : ''}
        </div>
        ${data.snapshot ? `
        <div class="ct-rep-snap-viewport">
          <img class="ct-rep-snap-img" src="${data.snapshot}" draggable="false" />
          <div class="ct-rep-snap-hint">Drag/scroll or +/− to zoom — the printed report matches this view</div>
          <div class="ct-rep-snap-zoom">
            <button type="button" class="ct-rep-snap-in" title="Zoom in">+</button>
            <button type="button" class="ct-rep-snap-out" title="Zoom out">−</button>
            <button type="button" class="ct-rep-snap-reset" title="Reset view">⤢</button>
          </div>
        </div>` : ''}
        <table class="ct-rep-table">
          <colgroup>
            <col style="width:13%"><col style="width:${sessionPct}%">
            ${unitColsHtml}
            <col style="width:8%"><col style="width:10%"><col style="width:17%">
          </colgroup>
          <thead>
            <tr>
              <th>Date</th>
              <th>Session</th>
              ${unitHeadHtml}
              <th class="ct-rep-num">Crew</th>
              <th class="ct-rep-num">Hours</th>
              <th class="ct-rep-num">Total Hours</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              <td></td>
              ${unitFootHtml}
              <td class="ct-rep-num"></td>
              <td class="ct-rep-num"></td>
              <td class="ct-rep-num">${data.totalManHours ? data.totalManHours.toFixed(1) : '–'}</td>
            </tr>
          </tfoot>
        </table>
        ${reportRatesHtml(data, 'ct-rep-rates')}
        ${reportPhotosHtml(data, 'ct-rep-photos', 'ct-rep-photo')}`
      if (reportBodyRef.current) {
        reportBodyRef.current.innerHTML = html
        reportBodyRef.current.querySelectorAll('.ct-rep-photo').forEach(img => {
          img.addEventListener('click', () => window.open(img.src, '_blank'))
        })
        if (data.snapshot) {
          const viewport = reportBodyRef.current.querySelector('.ct-rep-snap-viewport')
          if (opts.restoreZoom) {
            reportSnapZoom = opts.restoreZoom.zoom || 1
            reportSnapCropX = opts.restoreZoom.cropX || 0
            reportSnapCropY = opts.restoreZoom.cropY || 0
          } else {
            // Fresh snapshot each time a NEW report is generated — reset the
            // view, rather than carrying over the previous report's zoom/pan
            // (which may not even make sense against a differently
            // sized/shaped sheet).
            reportSnapZoom = 1; reportSnapCropX = 0; reportSnapCropY = 0
          }
          const tmp = new Image()
          tmp.onload = () => {
            reportSnapImgW = tmp.naturalWidth
            reportSnapImgH = tmp.naturalHeight
            reportSnapViewportW = viewport.clientWidth
            viewport.style.height = (reportSnapImgH / reportSnapImgW * reportSnapViewportW) + 'px'
            clampReportSnapCrop() // guards a restored zoom/crop that's no longer valid for some reason
            applyReportSnapTransform()
          }
          tmp.src = data.snapshot
          viewport.addEventListener('pointerdown', onReportSnapPointerDown)
          viewport.addEventListener('pointermove', onReportSnapPointerMove)
          viewport.addEventListener('pointerup', onReportSnapPointerUp)
          viewport.addEventListener('pointercancel', onReportSnapPointerUp)
          viewport.addEventListener('pointerleave', onReportSnapPointerUp)
          viewport.addEventListener('wheel', onReportSnapWheel, { passive: false })
          reportBodyRef.current.querySelector('.ct-rep-snap-in').addEventListener('click', () => setReportSnapZoom(reportSnapZoom * 1.3))
          reportBodyRef.current.querySelector('.ct-rep-snap-out').addEventListener('click', () => setReportSnapZoom(reportSnapZoom / 1.3))
          reportBodyRef.current.querySelector('.ct-rep-snap-reset').addEventListener('click', resetReportSnapView)
        }
      }
    }
    function closeDailyReport() {
      if (reportModalRef.current) reportModalRef.current.classList.remove('open')
    }

    // Fetches a (same-origin-CORS-enabled) image URL and returns it as a
    // data: URL — jsPDF's addImage needs actual pixel data, not a src it
    // can fetch itself the way a plain <img> tag could. Session photos
    // live in Supabase Storage same as everything else this app already
    // fetches cross-origin (see offlineCache.js's fetchAsBlob), so this
    // reuses that same proven fetch-then-blob approach rather than the
    // canvas+toDataURL route, which would additionally require the image
    // to load with crossOrigin set and risk a tainted-canvas security
    // error if the bucket's CORS headers are ever narrower than expected.
    async function urlToDataURL(url) {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`Fetch failed (${res.status}): ${url}`)
      const blob = await res.blob()
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = reject
        reader.readAsDataURL(blob)
      })
    }
    // jsPDF's addImage takes an explicit format rather than sniffing the
    // data: URL itself.
    function imageFormatFromDataUrl(dataUrl) {
      const m = /^data:image\/(\w+);/.exec(dataUrl)
      const t = m?.[1]?.toUpperCase()
      return t === 'JPG' ? 'JPEG' : (t || 'JPEG')
    }

    // Session completion photos come straight off a phone camera (often
    // 3000px+ and several MB each, sometimes HEIC-turned-JPEG) and
    // urlToDataURL fetches that raw file as-is — but the PDF only ever
    // draws a photo into a 1.15in box (see the photos loop below), same
    // order of magnitude as buildSheetSnapshot's own reasoning for capping
    // the floor-plan snapshot instead of embedding it at full scan
    // resolution. Without this, a report with even a handful of photos
    // across an "All Time" range balloons into the tens of MB — too big to
    // export or email, confirmed on a real report.
    const REPORT_PHOTO_MAX_DIM = 500
    const REPORT_PHOTO_JPEG_QUALITY = 0.8
    function shrinkPhotoDataUrl(dataUrl) {
      return new Promise(resolve => {
        const img = new Image()
        img.onload = () => {
          const scale = Math.min(1, REPORT_PHOTO_MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight))
          const w = Math.round(img.naturalWidth * scale)
          const h = Math.round(img.naturalHeight * scale)
          const c = document.createElement('canvas')
          c.width = w; c.height = h
          c.getContext('2d').drawImage(img, 0, 0, w, h)
          resolve(c.toDataURL('image/jpeg', REPORT_PHOTO_JPEG_QUALITY))
        }
        img.onerror = () => resolve(dataUrl) // fall back to the untouched fetch rather than dropping the photo
        img.src = dataUrl
      })
    }

    // The company logo (CompanyHub's handleLogoChange) is uploaded with no
    // resize/compression guardrail at all — a high-res PNG export can run
    // several MB on its own despite only ever being drawn into a ~1.25in
    // box here (see the logo embed below), same bloat this fixed for
    // session photos above. Unlike photos, a logo is usually a flat-color
    // mark on a transparent background, so it's kept as PNG (alpha-safe)
    // rather than flattened to JPEG, unless the source already was a JPEG.
    const REPORT_LOGO_MAX_DIM = 400
    function shrinkLogoDataUrl(dataUrl) {
      return new Promise(resolve => {
        const img = new Image()
        img.onload = () => {
          const scale = Math.min(1, REPORT_LOGO_MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight))
          if (scale === 1) { resolve(dataUrl); return }
          const w = Math.round(img.naturalWidth * scale)
          const h = Math.round(img.naturalHeight * scale)
          const c = document.createElement('canvas')
          c.width = w; c.height = h
          c.getContext('2d').drawImage(img, 0, 0, w, h)
          const isJpeg = /^data:image\/jpe?g/.test(dataUrl)
          resolve(isJpeg ? c.toDataURL('image/jpeg', 0.85) : c.toDataURL('image/png'))
        }
        img.onerror = () => resolve(dataUrl) // fall back to the untouched fetch rather than dropping the logo
        img.src = dataUrl
      })
    }

    // Builds the PDF ourselves (jsPDF + autoTable) instead of going
    // through the OS print dialog (window.print() on a hidden iframe, as
    // this used to). Safari/WebKit's print engine — on both iPadOS and
    // macOS — does not honor the CSS `@page { margin }` property at all;
    // it always applies its own fixed built-in print margin no matter
    // what value is set, which is why every attempt to shrink that
    // margin via CSS had zero visible effect. Generating the PDF
    // directly gives real control over margins/layout since there's no
    // OS print pipeline in the way — every coordinate below is ours.
    async function printDailyReportPDF() {
      const data = lastReportData
      if (!data) { alert('Generate a report first.'); return }

      const btn = printBtnRef.current
      if (btn) { btn.textContent = 'Generating…'; btn.style.pointerEvents = 'none'; btn.style.opacity = '0.6' }

      try {
        const doc = new jsPDF({ unit: 'in', format: 'letter' })
        const margin = 0.5
        const pageWidth = doc.internal.pageSize.getWidth()
        const pageHeight = doc.internal.pageSize.getHeight()
        const contentWidth = pageWidth - margin * 2
        const rate = v => v != null ? v.toLocaleString(undefined, { maximumFractionDigits: 1 }) : '–'
        // Title starts 1/8in below the margin — the logo (drawn at the
        // margin, independent of `y`) and the floor plan/table (its own
        // fixed 1.25in-from-top position, below) are both unaffected by
        // this and stay exactly where they are.
        let y = margin + 1 / 8

        function ensureRoom(h) {
          if (y + h > pageHeight - margin) { doc.addPage(); y = margin }
        }

        // Company logo — top-right corner, same spot as the on-screen
        // report, fixed at the page margin (0.5in, unchanged). Capped so
        // its bottom edge lands at 1.0625in from the page's top edge.
        if (data.logoUrl) {
          try {
            const logoDataUrl = await shrinkLogoDataUrl(await urlToDataURL(data.logoUrl))
            const props = doc.getImageProperties(logoDataUrl)
            const maxW = 1.25, maxH = 1.0625 - margin
            let w = maxW, h = w * props.height / props.width
            if (h > maxH) { h = maxH; w = h * props.width / props.height }
            doc.addImage(logoDataUrl, imageFormatFromDataUrl(logoDataUrl), pageWidth - margin - w, margin, w, h)
          } catch (e) {
            console.warn('[Canvas] Sheet Report: logo embed failed:', e)
          }
        }

        // Title — project name in black, scope name in green, same as the
        // on-screen report's own highlighted scope name.
        doc.setFont(undefined, 'bold')
        doc.setFontSize(16)
        doc.setTextColor('#1c1c1a')
        const labelText = `${data.label} — `
        doc.text(labelText, margin, y)
        doc.setTextColor('#16a34a')
        doc.text(data.scopeLabel, margin + doc.getTextWidth(labelText), y)
        y += 0.24

        // Sheet name, plus percent complete right after it in the same blue
        // as the on-screen header's own "% of target" stat (see
        // updateSFDisplay) — same figure, just surfaced here too. Font
        // weight deliberately left as whatever it already was (inherited
        // bold from the title above) rather than reset here, so the sheet
        // name's own look is unchanged from before this was added.
        doc.setFontSize(11)
        doc.setTextColor('#6b7280')
        doc.text(data.sheetName, margin, y)
        if (data.percentComplete != null) {
          const sheetNameWidth = doc.getTextWidth(data.sheetName)
          doc.setFont(undefined, 'bold')
          doc.setTextColor('#3b82f6')
          doc.text(` — ${data.percentComplete}% Complete`, margin + sheetNameWidth, y)
        }
        y += 0.2

        // "Production Tracking Report" • range • generated — explicit grey
        // here now rather than relying on inheriting it from the sheet-name
        // line above: the percent-complete segment just set blue, and
        // jsPDF has no "reset to default" call, only ever "set to X".
        doc.setFont(undefined, 'normal')
        doc.setFontSize(9)
        doc.setTextColor('#6b7280')
        doc.text(`Production Tracking Report    •    ${data.range}    •    Generated ${data.generated}`, margin, y)
        y += 0.18

        // Header zone bottom is at 1.25in from the page's top edge (both
        // the header text and the logo live above this line) — floor
        // plan/table starts 1/16in below that, a small buffer so it
        // doesn't crowd right up against the logo's bottom edge.
        y = 1.25 + 1 / 16

        // Snapshot — its own wider 0.75in side margins rather than the
        // page's tighter 0.4in text/table margin, so it reads as the
        // report's centerpiece. Still capped by height (a portrait/square
        // sheet would otherwise run tall enough to push the table onto
        // extra pages even for a small report), just a much taller cap
        // than before — 4.5in was squeezing anything but a very wide
        // landscape sheet down well short of the width it had room for.
        if (data.snapshot) {
          try {
            // Cropped to whatever region the on-screen preview is currently
            // zoomed/panned to (see cropReportSnapshotForPrint) — resolves
            // the snapshot untouched if the view is still at its default
            // fit, so an un-zoomed report prints exactly as it always has.
            const snapshotForPrint = await cropReportSnapshotForPrint(data.snapshot)
            const props = doc.getImageProperties(snapshotForPrint)
            const imgMargin = 0.75
            let w = pageWidth - imgMargin * 2
            let h = w * props.height / props.width
            const maxH = 7.0
            if (h > maxH) { h = maxH; w = h * props.width / props.height }
            ensureRoom(h)
            doc.addImage(snapshotForPrint, imageFormatFromDataUrl(snapshotForPrint), (pageWidth - w) / 2, y, w, h)
            y += h + 0.18
          } catch (e) {
            console.warn('[Canvas] Sheet Report: snapshot embed failed:', e)
          }
        }

        // Table — Session gets the most width, same allocation as the
        // on-screen report's own colgroup, and for the same reason: it's
        // the field most likely to need room, everything else is short.
        // Only the unit(s) actually present (data.units — see
        // generateSheetReport) get a column at all; a sheet tracked purely
        // in 'each' has nothing to show in SF/LF, so those drop entirely
        // rather than sit as a column of dashes, and Each shows in their
        // place instead.
        const unitCount = data.units.length
        const sessionColWidth = unitCount <= 1 ? 0.41 : unitCount === 2 ? 0.33 : 0.25
        const head = ['Date', 'Session', ...data.units.map(u => u.label), 'Crew', 'Hours', 'Total Hours']
        // bodyMeta runs parallel to body (one entry per row) so didParseCell/
        // didDrawCell below know what each row actually is — a plain session
        // row (color dot, normal weight) or a category subtotal row (bold,
        // no dot) — without having to re-derive it from the row's own cell
        // text. Grouped-with-subtotals when this page has tags (see
        // groupReportRowsByCategory), otherwise the same flat list as
        // always, both built from the same reportSessionRow/reportSubtotalRow
        // helpers the on-screen report's reportRowHtml/reportSubtotalRowHtml
        // mirror.
        const sessionRow = r => [
          r.date, r.name,
          ...data.units.map(u => r[u.key] ? Math.round(r[u.key]).toLocaleString() : '–'),
          r.crew || '–',
          r.hours ? r.hours.toFixed(1) : '–',
          r.manHours ? r.manHours.toFixed(1) : '–',
        ]
        const subtotalRow = g => [
          { content: `${g.category} — Subtotal`, colSpan: 2 },
          ...data.units.map(u => Math.round(g.totals[u.key]).toLocaleString()),
          '', '',
          g.totals.manHours.toFixed(1),
        ]
        const body = [], bodyMeta = []
        const groups = groupReportRowsByCategory(data)
        if (!groups) {
          data.rows.forEach(r => { body.push(sessionRow(r)); bodyMeta.push({ type: 'session', color: r.color }) })
        } else {
          groups.forEach(g => {
            g.rows.forEach(r => { body.push(sessionRow(r)); bodyMeta.push({ type: 'session', color: r.color }) })
            body.push(subtotalRow(g)); bodyMeta.push({ type: 'subtotal' })
          })
        }
        const foot = ['Total', '',
          ...data.units.map(u => u.total ? Math.round(u.total).toLocaleString() : '–'),
          '', '',
          data.totalManHours ? data.totalManHours.toFixed(1) : '–',
        ]
        const columnStyles = {
          0: { cellWidth: contentWidth * 0.13 },
          1: { cellWidth: contentWidth * sessionColWidth, cellPadding: { top: 0.06, right: 0.06, bottom: 0.06, left: 0.22 } },
        }
        let col = 2
        data.units.forEach((u, i) => {
          columnStyles[col++] = { cellWidth: contentWidth * (i === 0 ? 0.11 : 0.08), halign: 'right' }
        })
        columnStyles[col++] = { cellWidth: contentWidth * 0.08, halign: 'right' } // Crew
        columnStyles[col++] = { cellWidth: contentWidth * 0.10, halign: 'right' } // Hours
        columnStyles[col] = { cellWidth: contentWidth * 0.17, halign: 'right' }   // Total Hours

        autoTable(doc, {
          startY: y,
          margin: { top: margin, right: margin, bottom: margin, left: margin },
          head: [head],
          body,
          foot: [foot],
          styles: { fontSize: 9, cellPadding: 0.06, textColor: '#1c1c1a', lineColor: '#e5e7eb', lineWidth: 0.005 },
          headStyles: { fontSize: 7, textColor: '#6b7280', fontStyle: 'bold', fillColor: false },
          footStyles: { fontStyle: 'bold', textColor: '#1c1c1a', fillColor: false, lineWidth: { top: 0.02 } },
          columnStyles,
          // Right-alignment from columnStyles wasn't reliably reaching the
          // foot row (its "Total" figures rendered a bit left of where the
          // body's right-aligned numbers above them landed) — forcing it
          // here, after normal style resolution, guarantees the foot
          // matches every numeric column's alignment above it exactly.
          didParseCell(hook) {
            // A category subtotal row gets the same bold/right-align
            // treatment as the Total foot row below it, so it reads as a
            // subtotal rather than just another session line.
            if (hook.section === 'body' && bodyMeta[hook.row.index]?.type === 'subtotal') {
              hook.cell.styles.fontStyle = 'bold'
              const wanted = columnStyles[hook.column.index]?.halign
              if (wanted) hook.cell.styles.halign = wanted
              return
            }
            if (hook.section !== 'foot') return
            const wanted = columnStyles[hook.column.index]?.halign
            if (wanted) hook.cell.styles.halign = wanted
          },
          // Each session's color dot, same as the on-screen report — the
          // extra left cellPadding on the Session column (above) is the
          // room reserved for it so it doesn't overlap the name. Skipped
          // for a category subtotal row (bodyMeta), which has no session
          // color of its own to show.
          didDrawCell(hook) {
            if (hook.section !== 'body' || hook.column.index !== 1) return
            const meta = bodyMeta[hook.row.index]
            if (meta?.type !== 'session') return
            doc.setFillColor(meta.color || '#4ade80')
            doc.circle(hook.cell.x + 0.09, hook.cell.y + hook.cell.height / 2, 0.035, 'F')
          },
        })
        y = doc.lastAutoTable.finalY + 0.2

        // Rates — the two numbers bold, same as <strong> in the on-screen
        // report; jsPDF applies one style per text() call, so this is
        // built as a run of separate calls rather than one string.
        ensureRoom(0.2)
        doc.setFontSize(9)
        let rx = margin
        function ratesSeg(text, { bold = false, color = '#374151' } = {}) {
          doc.setFont(undefined, bold ? 'bold' : 'normal')
          doc.setTextColor(color)
          doc.text(text, rx, y)
          rx += doc.getTextWidth(text)
        }
        data.units.forEach((u, i) => {
          if (i > 0) ratesSeg('    ')
          ratesSeg(`${u.label} / Man-Hour: `)
          ratesSeg(rate(u.perManHour), { bold: true, color: '#1c1c1a' })
          ratesSeg(`    ${u.label} / Day: `)
          ratesSeg(rate(u.perDay), { bold: true, color: '#1c1c1a' })
        })
        if (data.lunchBreakMinutes > 0) {
          ratesSeg(`    ${data.lunchBreakMinutes}-minute lunch/person deducted from man-hours`, { color: '#9ca3af' })
        }
        doc.setFont(undefined, 'normal')
        y += 0.3

        // Photos — same per-session color border as the on-screen report.
        // Fetched one at a time (not Promise.all) so a slow/broken photo
        // only delays its own placement, not every photo after it.
        if (data.photos?.length) {
          const size = 1.15
          const gap = 0.12
          let x = margin
          ensureRoom(size)
          for (const p of data.photos) {
            if (x + size > pageWidth - margin) { x = margin; y += size + gap; ensureRoom(size) }
            try {
              const dataUrl = await shrinkPhotoDataUrl(await urlToDataURL(p.url))
              doc.addImage(dataUrl, imageFormatFromDataUrl(dataUrl), x, y, size, size)
              doc.setDrawColor(p.color || '#4ade80')
              doc.setLineWidth(0.02)
              doc.rect(x, y, size, size)
            } catch (e) {
              console.warn('[Canvas] Sheet Report: photo embed failed, skipping:', p.url, e)
            }
            x += size + gap
          }
        }

        // On an installed-to-homescreen iPad PWA, doc.save()'s <a download>
        // click doesn't trigger a real silent download — iOS Safari doesn't
        // honor the download attribute, so it navigates the whole PWA
        // window to a blob: URL instead, landing on a full-page native PDF
        // viewer. That IS the preview the person wants before actually
        // printing/saving, so this keeps it (a Web Share API version was
        // tried and reverted — it skips the preview entirely, going
        // straight to the share sheet, which wasn't the actual ask). What
        // needed fixing instead is only that tapping that native viewer's
        // own back arrow/X didn't reliably return here: it's a real
        // navigation away from the SPA, and relying on bfcache to restore
        // this modal on "back" isn't reliable — in practice it was more
        // often reloading the app from scratch and losing it. See
        // persistReportForReturn below and its restore counterpart in the
        // init effect for how this is made to come back deterministically
        // instead, zoom/pan included.
        persistReportForReturn()
        doc.save(`Sheet Report - ${data.sheetName}.pdf`)
      } catch (e) {
        console.error('[Canvas] Sheet Report PDF generation failed:', e)
        alert('Failed to generate the PDF: ' + (e.message || 'check console'))
      } finally {
        if (btn) { btn.textContent = 'Print / Save as PDF'; btn.style.pointerEvents = ''; btn.style.opacity = '' }
      }
    }

    // ── RESIZE ────────────────────────────────────────────────────────────────
    function onResize() {
      if (!activePage) return
      cW = wrap.clientWidth; cH = wrap.clientHeight
      for (const c of [planEl, hlEl, penEl, countEl, drawEl]) {
        c.width = Math.round(cW*DPR); c.height = Math.round(cH*DPR)
        c.style.width = cW+'px'; c.style.height = cH+'px'
      }
      applyDPRTransform(); redrawAll()
    }

    // ── SUPABASE: LOAD SESSIONS ───────────────────────────────────────────────
    // Handles legacy base64 data URLs, legacy Storage public URLs, and (now)
    // bare Storage paths (see resolveStorageUrl) — crossOrigin is a no-op
    // for data: URLs and required for reading storage URLs back into a
    // canvas without tainting it.
    // preResolvedUrl lets a caller that already batch-resolved several of
    // these in parallel (see loadSessionsFromSupabase) skip a redundant
    // signing round trip here — ignored for data: URLs either way.
    async function loadCanvasFromDataUrl(dataUrl, targetW, targetH, preResolvedUrl) {
      if (!dataUrl) return null
      // A "Paint More" edit re-uploads to the SAME Storage path every time
      // (see uploadCanvasToStorage — the path is keyed by session id, not a
      // fresh timestamp), so the pre-fix public URL never changed across
      // edits even though the file content did, and a manually-appended
      // cache-busting query param was needed here to stop the browser
      // serving the pre-edit image on reload. resolveStorageUrl's signed
      // URL is already unique per call (its own signature/expiry differ
      // every time), so that's no longer needed — and appending an extra
      // ad hoc query param onto a signed URL would invalidate its
      // signature anyway. Irrelevant either way for legacy `data:` URLs,
      // which resolveStorageUrl passes through unchanged.
      const isDataUrl = dataUrl.startsWith('data:')
      const fetchUrl = isDataUrl ? dataUrl : (preResolvedUrl !== undefined ? preResolvedUrl : await resolveStorageUrl(dataUrl))
      if (!fetchUrl) return null
      // Cross-device sessions: a source saved on desktop (uncapped flat-image
      // resolution) can be far bigger than this device needs. Decoding it at
      // native size first (a canvas potentially 80M+ pixels) then downscaling
      // is exactly the oversized-canvas failure mode capped everywhere else
      // in this file — on iOS Safari, drawImage at that scale can silently
      // produce a near-empty result rather than an error (confirmed via
      // on-device diagnostics: a loaded 10368x7776 source ended up with only
      // ~1000 non-transparent pixels after resize). createImageBitmap's
      // resize option decodes straight to the target size, never
      // materializing the full-resolution intermediate.
      if (targetW && targetH && typeof createImageBitmap === 'function') {
        try {
          const res = await fetch(fetchUrl, { cache: 'no-store' })
          const blob = await res.blob()
          const bitmap = await createImageBitmap(blob, {
            resizeWidth: targetW, resizeHeight: targetH, resizeQuality: 'high',
          })
          const c = document.createElement('canvas'); c.width = targetW; c.height = targetH
          const cCtx = c.getContext('2d')
          if (cCtx) cCtx.drawImage(bitmap, 0, 0)
          bitmap.close()
          return c
        } catch (e) {
          console.warn('[Canvas] createImageBitmap resize decode failed, falling back:', e)
        }
      }
      try {
        const img = new Image()
        img.crossOrigin = 'anonymous'
        const loaded = new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = fetchUrl })
        const timedOut = new Promise((_, reject) => setTimeout(() => reject(new Error('Image load timed out')), 10000))
        await Promise.race([loaded, timedOut])
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
        const cCtx = c.getContext('2d')
        if (cCtx && c.width > 0) cCtx.drawImage(img, 0, 0)
        return c
      } catch (e) {
        console.warn('[Canvas] Failed to load canvas from data URL', e)
        return null
      }
    }

    async function loadCanvasFromUrl(stored) {
      if (!stored) return null
      try {
        const url = await resolveStorageUrl(stored)
        if (!url) return null
        const img = new Image()
        await new Promise((resolve, reject) => {
          img.onload = resolve; img.onerror = reject
          img.src = url
        })
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
        const cCtx = c.getContext('2d')
        if (cCtx && c.width > 0) cCtx.drawImage(img, 0, 0)
        return c
      } catch { return null }
    }

    async function loadSessionsFromSupabase() {
      console.log('[Canvas] Loading all sessions for page', pageId)
      const tStart = performance.now()
      // Clear existing sessions to avoid duplicates if this is called more than once
      if (activePage) activePage.sessions = []
      // Load all sessions (not just today) for persistent markup
      const { data: dbSessions, error } = await supabase
        .from('sessions')
        .select('*, profiles(full_name, avatar_color)')
        .eq('page_id', pageId)
        .order('created_at', {ascending: true})
      const tQuery = performance.now()

      console.log('[Canvas] Supabase returned', dbSessions?.length, 'sessions, error:', error, '— query took', (tQuery - tStart).toFixed(0), 'ms')
      if (error) { console.error('[Canvas] Error loading sessions:', error); return }
      if (!dbSessions?.length) { console.log('[Canvas] No sessions found'); return }

      // Legacy rows inline their markup as base64 data: URLs directly in
      // this table instead of a Storage path (see the migration note atop
      // this file) — the row fetch above already paid for transferring
      // that text, so a page that's mostly legacy sessions can be slow
      // well before any image decoding starts. This surfaces that case
      // instead of leaving it indistinguishable from a slow decode/sign step.
      let inlineBytes = 0, inlineCount = 0
      for (const s of dbSessions) {
        if (s.highlight_data?.startsWith('data:')) { inlineBytes += s.highlight_data.length; inlineCount++ }
        if (s.pen_data?.startsWith('data:')) { inlineBytes += s.pen_data.length; inlineCount++ }
      }
      if (inlineCount) console.warn('[Canvas]', inlineCount, 'legacy inline data: canvases on this page —', (inlineBytes / 1024 / 1024).toFixed(1), 'MB transferred as part of the sessions query itself')

      console.log('[Canvas] Loading', dbSessions.length, 'sessions')
      // Each session's hl/pen canvas needs its own signed URL now (the
      // bucket is private) — signing is a network round trip, and doing it
      // one session at a time inside the loop below (as loadCanvasFromDataUrl
      // did on its own) serialized every one of those round trips, visibly
      // slowing down a page with many sessions. resolveStorageUrlMap signs
      // them all in a single Storage API call instead of one round trip per
      // path — on a long job's worth of sessions over a mobile connection,
      // that's the difference between one request's latency and dozens of
      // them, even when those dozens run "in parallel" (the browser still
      // caps concurrent connections per origin).
      const storagePaths = new Set()
      for (const dbSess of dbSessions) {
        if (dbSess.highlight_data && !dbSess.highlight_data.startsWith('data:')) storagePaths.add(dbSess.highlight_data)
        if (dbSess.pen_data && !dbSess.pen_data.startsWith('data:')) storagePaths.add(dbSess.pen_data)
      }
      const resolvedUrls = await resolveStorageUrlMap([...storagePaths])
      const tSigned = performance.now()
      console.log('[Canvas] Signed', storagePaths.size, 'storage paths in', (tSigned - tQuery).toFixed(0), 'ms')

      // Decodes one session's hl/pen canvases plus its markup JSON into the
      // session object renderSessions/redrawAll expect, or null to skip it
      // (deleted, or no usable hlCanvas). id is precomputed by the caller
      // rather than taken from sessionCounter in here, since several of
      // these now run concurrently (see the worker pool below) and
      // sessionCounter++ needs to stay deterministic regardless of which
      // one finishes first.
      async function loadOneSession(dbSess, id) {
        if (deletedSessionIds.has(dbSess.id)) return null
        const tw = activePage.image.width, th = activePage.image.height
        // hl and pen used to be awaited one after the other here — no
        // reason to serialize two independent decodes of the same session.
        let [hlCanvas, penCanvas] = await Promise.all([
          dbSess.highlight_data
            ? loadCanvasFromDataUrl(dbSess.highlight_data, tw, th, resolvedUrls.get(dbSess.highlight_data))
            : null,
          dbSess.pen_data
            ? loadCanvasFromDataUrl(dbSess.pen_data, tw, th, resolvedUrls.get(dbSess.pen_data))
            : null,
        ])

        // Legacy sessions stored highlight_data as a base64 data: URL (new
        // sessions upload to Storage instead — see uploadCanvasToStorage).
        // If <img src="data:..."> silently fails to decode on iPad Safari,
        // retry via fetch()+blob, which goes through a different decode path.
        if (!hlCanvas && dbSess.highlight_data?.startsWith('data:')) {
          console.warn('[Canvas] Data URL load failed, trying blob approach')
          let blobUrl = null
          try {
            const res = await fetch(dbSess.highlight_data)
            const blob = await res.blob()
            // Same oversized-canvas risk as the primary path — decode
            // straight to target size when possible, native size otherwise.
            if (typeof createImageBitmap === 'function') {
              const bitmap = await createImageBitmap(blob, { resizeWidth: tw, resizeHeight: th, resizeQuality: 'high' })
              const c = document.createElement('canvas'); c.width = tw; c.height = th
              const cCtx = c.getContext('2d')
              if (cCtx) cCtx.drawImage(bitmap, 0, 0)
              bitmap.close()
              hlCanvas = c
            } else {
              blobUrl = URL.createObjectURL(blob)
              const img = new Image()
              await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = blobUrl })
              const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
              const cCtx = c.getContext('2d')
              if (cCtx && c.width > 0) cCtx.drawImage(img, 0, 0)
              hlCanvas = c
            }
          } catch (e) {
            console.warn('[Canvas] Blob fallback also failed:', e)
          } finally {
            if (blobUrl) URL.revokeObjectURL(blobUrl)
          }
        }

        if (!hlCanvas || hlCanvas.width === 0) {
          console.warn('[Canvas] Skipping session with invalid hlCanvas:', dbSess.id)
          return null
        }

        const img = activePage.image
        if (hlCanvas.width !== img.width || hlCanvas.height !== img.height) {
          const tmp = document.createElement('canvas')
          tmp.width = img.width; tmp.height = img.height
          const tmpCtx = tmp.getContext('2d')
          if (tmpCtx && tmp.width > 0) tmpCtx.drawImage(hlCanvas, 0, 0, img.width, img.height)
          hlCanvas = tmp
        }
        if (penCanvas && (penCanvas.width !== img.width || penCanvas.height !== img.height)) {
          const tmp = document.createElement('canvas')
          tmp.width = img.width; tmp.height = img.height
          const tmpCtx = tmp.getContext('2d')
          if (tmpCtx && tmp.width > 0) tmpCtx.drawImage(penCanvas, 0, 0, img.width, img.height)
          penCanvas = tmp
        }
        if (!penCanvas) {
          penCanvas = document.createElement('canvas')
          penCanvas.width = img.width; penCanvas.height = img.height
        }

        let countMarkers = []
        try {
          const raw = dbSess.count_data
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
          if (Array.isArray(parsed)) {
            // Legacy shape: bare marker array, no size reference was ever
            // saved — best effort, used as-is (matches pre-fix behavior).
            countMarkers = parsed
          } else if (parsed?.markers) {
            // {w, h, markers}: rescale from the saving device's image size
            // to this device's, same idea as the hlCanvas/penCanvas resize
            // just above — otherwise a marker placed on iPad's capped tiled
            // resolution lands nowhere near the right spot on desktop's full
            // one (and vice versa).
            const sx = parsed.w ? img.width / parsed.w : 1
            const sy = parsed.h ? img.height / parsed.h : 1
            countMarkers = parsed.markers.map(m => ({ ...m, x: m.x * sx, y: m.y * sy }))
          }
        } catch {}

        let lfLines = []
        try {
          const raw = dbSess.lf_data
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
          if (parsed?.lines) {
            // Same cross-device rescaling as count markers above.
            const sx = parsed.w ? img.width / parsed.w : 1
            const sy = parsed.h ? img.height / parsed.h : 1
            lfLines = parsed.lines.map(l => ({...l, points: l.points.map(pt => ({...pt, x: pt.x * sx, y: pt.y * sy}))}))
          }
        } catch {}

        let textLabels = []
        try {
          const raw = dbSess.text_data
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
          if (parsed?.labels) {
            // Same cross-device rescaling as count markers/LF lines above —
            // each label is a box now, so all four bounds need it, not just
            // one point.
            const sx = parsed.w ? img.width / parsed.w : 1
            const sy = parsed.h ? img.height / parsed.h : 1
            textLabels = parsed.labels.map(t => ({
              ...t, minX: t.minX * sx, minY: t.minY * sy, maxX: t.maxX * sx, maxY: t.maxY * sy,
              fontSize: (t.fontSize || 24) * ((sx + sy) / 2),
            }))
          }
        } catch {}

        const date = dbSess.work_date || getCurrentDate()

        return {
          id,
          name:         dbSess.name || 'Session',
          color:        dbSess.color || '#facc15',
          userName:     dbSess.profiles?.full_name || 'User',
          userColor:    dbSess.profiles?.avatar_color || dbSess.color || '#facc15',
          sf:           parseFloat(dbSess.sf) || 0,
          count:        countMarkers.length || 0,
          lf:           parseFloat(dbSess.lf) || 0,
          hlCanvas, penCanvas, countMarkers, lfLines, textLabels,
          pageId:       activePage.id,
          pageName:     activePage.name,
          date,
          time:         dbSess.created_at ? new Date(dbSess.created_at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '',
          crewSize:     dbSess.crew_size ?? null,
          hoursWorked:  dbSess.hours_worked ?? null,
          totalHours:   dbSess.total_hours ?? null,
          tagId:        dbSess.tag_id ?? null,
          photos:       Array.isArray(dbSess.photos) ? dbSess.photos : [],
          supabaseId:   dbSess.id,
        }
      }

      // Ids are assigned up front, synchronously, so session order stays
      // tied to created_at (dbSessions' own order) no matter which worker
      // below finishes first.
      const ids = dbSessions.map(() => sessionCounter++)
      const results = new Array(dbSessions.length).fill(null)
      // Each session can mean two full-size image decodes (hl + pen) — on a
      // page with a long history, decoding all of them at once risks the
      // same oversized-canvas memory pressure already worked around above
      // for a single session. A small worker pool (same pattern as
      // offlineCache.js's tile pyramid download) gets most of the
      // wall-clock win of loading sessions in parallel without trying to
      // decode all of them at once.
      const CONCURRENCY = 4
      let nextIdx = 0
      async function sessionWorker() {
        while (nextIdx < dbSessions.length) {
          const idx = nextIdx++
          results[idx] = await loadOneSession(dbSessions[idx], ids[idx])
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, dbSessions.length) }, sessionWorker))
      for (const session of results) {
        if (session) activePage.sessions.push(session)
      }
      const tDecoded = performance.now()

      console.log('[Canvas] Sessions loaded:', activePage.sessions.length,
        '— decode took', (tDecoded - tSigned).toFixed(0), 'ms, total', (tDecoded - tStart).toFixed(0), 'ms')
      invalidateSessions()
      redrawAll(); renderSessions(); updateSF(); updateProgressBar(); saveDayToHistory()
      // Defensive second pass on Safari/iPad: every session's canvas is
      // already fully decoded by this point (this line runs after the
      // await-based loop above), so this isn't expected to change anything —
      // but it's cheap insurance against whatever timing quirk is behind
      // sessions loading correctly yet not appearing on iPad.
      if (isSafari || isIPad) {
        setTimeout(() => {
          invalidateSessions()
          redrawAll(); renderSessions(); updateSF()
        }, 100)
      }
    }

    // ── REALTIME SUBSCRIPTION ─────────────────────────────────────────────────
    function startRealtime() {
      // Remove any existing channel before creating a new one to prevent
      // "cannot add postgres_changes callbacks after subscribe()" errors on re-render
      if (realtimeSub) {
        supabase.removeChannel(realtimeSub)
        realtimeSub = null
      }
      realtimeSub = supabase
        .channel(`canvas_sessions_${pageId}_${Date.now()}`)
        .on('postgres_changes', {
          event: 'INSERT', schema: 'public', table: 'sessions',
          filter: `page_id=eq.${pageId}`,
        }, async payload => {
          const row = payload.new
          if (row.user_id === user.id) return  // skip our own saves
          if (deletedSessionIds.has(row.id)) return  // skip re-insertion of deleted sessions
          console.log('[Canvas] Realtime: new session from another user')
          const data = row.strokes
          if (!data) return
          let hlCanvas = null, penCanvas = null
          if (data.type === 'canvas_v3') {
            const tw = activePage?.image.width, th = activePage?.image.height
            ;[hlCanvas, penCanvas] = await Promise.all([
              loadCanvasFromDataUrl(data.highlight_data, tw, th),
              loadCanvasFromDataUrl(data.pen_data, tw, th),
            ])
          } else if (data.type === 'canvas_v2') {
            ;[hlCanvas, penCanvas] = await Promise.all([
              loadCanvasFromUrl(data.hlUrl),
              loadCanvasFromUrl(data.penUrl),
            ])
          }
          if (!hlCanvas || !activePage) return
          const img = activePage.image
          if (hlCanvas.width !== img.width || hlCanvas.height !== img.height) {
            const tmp = document.createElement('canvas'); tmp.width = img.width; tmp.height = img.height
            const tmpCtx = tmp.getContext('2d')
            if (tmpCtx && tmp.width > 0) tmpCtx.drawImage(hlCanvas, 0, 0, img.width, img.height)
            hlCanvas = tmp
          }
          if (!penCanvas) { penCanvas = document.createElement('canvas'); penCanvas.width = img.width; penCanvas.height = img.height }
          const date = row.date || getCurrentDate()
          activePage.sessions.push({
            id: sessionCounter++,
            name: data.name || 'Team member', color: data.color || '#4ade80',
            userColor: data.userColor || '#4ade80', userName: data.userName || 'Team member',
            sf: row.sf_calculated || 0, hlCanvas, penCanvas, countMarkers: [],
            pageId: activePage.id, pageName: activePage.name, time: data.time || '', date,
            supabaseId: row.id,
          })
          invalidateSessions(); redrawAll(); renderSessions(); updateSF()
          showToast('New session from a team member')
        })
        .subscribe()
    }

    // Decodes a cached Blob (a session's markup PNG, downloaded ahead of time
    // for offline use — see src/lib/offlineCache.js) straight to a canvas at
    // the given size, no network fetch involved. Same resize-on-decode
    // approach as loadCanvasFromDataUrl, for the same reason: decoding at
    // native size first on a source saved at a different device's
    // resolution risks the oversized-canvas failure this file caps
    // everywhere else.
    async function blobToCanvas(blob, targetW, targetH) {
      try {
        if (targetW && targetH && typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(blob, { resizeWidth: targetW, resizeHeight: targetH, resizeQuality: 'high' })
          const c = document.createElement('canvas'); c.width = targetW; c.height = targetH
          const cCtx = c.getContext('2d')
          if (cCtx) cCtx.drawImage(bitmap, 0, 0)
          bitmap.close()
          return c
        }
        const blobUrl = URL.createObjectURL(blob)
        try {
          const img = new Image()
          await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = blobUrl })
          const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
          const cCtx = c.getContext('2d')
          if (cCtx && c.width > 0) cCtx.drawImage(img, 0, 0)
          return c
        } finally {
          URL.revokeObjectURL(blobUrl)
        }
      } catch (e) {
        console.warn('[Canvas] blobToCanvas failed:', e)
        return null
      }
    }

    // Renders a sheet entirely from what was downloaded ahead of time for
    // offline use (see src/lib/offlineCache.js) — no network calls at all.
    // Uses the same OpenSeadragon tiled viewer as the online path when a
    // full tile pyramid was cached (matching online sharpness at any zoom
    // level), falling back to a flat capped image when it wasn't — either
    // because this page was never tiled, or the pyramid download failed and
    // cachePage() stitched/rendered a flat fallback instead.
    // Builds one renderable session object from a cached (IndexedDB) session
    // record — shared by initFromCache (the offline-fallback path) and
    // paintCachedSessionsForInstantFeedback below (the online fast-paint
    // path), so the two never quietly drift apart. Returns null for a
    // session with no usable hlCanvas (mirrors initFromCache's own
    // `continue` for that case).
    async function cachedSessionToObject(cs, page) {
      const hlCanvas = cs.hlBlob ? await blobToCanvas(cs.hlBlob, page.image.width, page.image.height) : null
      if (!hlCanvas || hlCanvas.width === 0) return null
      const penCanvas = cs.penBlob ? await blobToCanvas(cs.penBlob, page.image.width, page.image.height) : null

      let countMarkers = []
      try {
        const parsed = cs.count_data
        if (parsed?.markers) {
          const sx = parsed.w ? page.image.width / parsed.w : 1, sy = parsed.h ? page.image.height / parsed.h : 1
          countMarkers = parsed.markers.map(m => ({ ...m, x: m.x * sx, y: m.y * sy }))
        }
      } catch {}
      let lfLines = []
      try {
        const parsed = cs.lf_data
        if (parsed?.lines) {
          const sx = parsed.w ? page.image.width / parsed.w : 1, sy = parsed.h ? page.image.height / parsed.h : 1
          lfLines = parsed.lines.map(l => ({ ...l, points: l.points.map(pt => ({ ...pt, x: pt.x * sx, y: pt.y * sy })) }))
        }
      } catch {}
      let textLabels = []
      try {
        const parsed = cs.text_data
        if (parsed?.labels) {
          const sx = parsed.w ? page.image.width / parsed.w : 1, sy = parsed.h ? page.image.height / parsed.h : 1
          textLabels = parsed.labels.map(t => ({
            ...t, minX: t.minX * sx, minY: t.minY * sy, maxX: t.maxX * sx, maxY: t.maxY * sy,
            fontSize: (t.fontSize || 24) * ((sx + sy) / 2),
          }))
        }
      } catch {}

      return {
        id: sessionCounter++,
        name: cs.name || 'Session',
        color: cs.color || '#facc15',
        userName: cs.profiles?.full_name || 'User',
        userColor: cs.profiles?.avatar_color || cs.color || '#facc15',
        sf: parseFloat(cs.sf) || 0,
        count: countMarkers.length || 0,
        lf: parseFloat(cs.lf) || 0,
        hlCanvas, penCanvas, countMarkers, lfLines, textLabels,
        pageId: page.id,
        pageName: page.name,
        date: cs.work_date || getCurrentDate(),
        time: cs.created_at ? new Date(cs.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
        crewSize: cs.crew_size ?? null,
        hoursWorked: cs.hours_worked ?? null,
        totalHours: cs.total_hours ?? null,
        tagId: cs.tag_id ?? null,
        // Cached as real bytes (see offlineCache.js) — converted to
        // blob: URLs here rather than at download time so they aren't
        // held open for the whole time the device stays offline/mid-paint.
        photos: Array.isArray(cs.photoBlobs) ? cs.photoBlobs.map(b => URL.createObjectURL(b)) : [],
        supabaseId: cs.id,
      }
    }

    // Shows whatever's already cached locally for this page the instant the
    // floor plan itself is ready, rather than leaving the sheet blank for
    // however long the real fetch+decode below takes — the common case this
    // targets is iOS discarding a backgrounded tab's memory and reloading it
    // from scratch the moment someone switches back (the floor plan/tile
    // pyramid is comparatively quick; decoding every session's full-size
    // hl/pen canvas over the network is what actually took several seconds
    // on a sheet with any real history). Purely cosmetic/best-effort: nothing
    // here is awaited by the caller in a way that blocks it, any failure is
    // swallowed, and loadSessionsFromSupabase() right after this always
    // clears activePage.sessions before repopulating it with the
    // authoritative set (including anything a teammate saved elsewhere while
    // this device was backgrounded) — so a stale or missing cache just means
    // this is a no-op, never wrong data left on screen.
    async function paintCachedSessionsForInstantFeedback() {
      try {
        const cached = await getCachedPage(pageId)
        if (!cached?.sessions?.length || !activePage?.image) return
        for (const cs of cached.sessions) {
          const session = await cachedSessionToObject(cs, activePage)
          if (session) activePage.sessions.push(session)
        }
        if (activePage.sessions.length) {
          invalidateSessions()
          redrawAll(); renderSessions(); updateSF(); updateProgressBar()
        }
      } catch (e) {
        console.warn('[Canvas] Cache pre-paint skipped (non-fatal):', e)
      }
    }

    async function initFromCache(cachedPage) {
      const uz = uploadZoneRef.current
      function uzShow(icon, title, sub) {
        uz.innerHTML = `<div class="ct-upload-box"><div class="ct-upload-icon">${icon}</div><div class="ct-upload-title">${title}</div><div class="ct-upload-sub">${sub}</div></div>`
        uz.classList.remove('hidden')
      }
      uzShow('', 'Loading floor plan…', 'Loading offline copy…')

      dbProjectId = cachedPage.projectId
      if (pageTitleRef.current) pageTitleRef.current.textContent = cachedPage.name

      const cachedProject = await getCachedProject(cachedPage.projectId)
      if (cachedProject) {
        if (cachedProject.daily_sf_target) todayTarget = cachedProject.daily_sf_target
        if (cachedProject.total_sf_target) totalBuildingSF = cachedProject.total_sf_target
        if (cachedProject.cost) projectCost = cachedProject.cost
        projectName = cachedProject.name || ''
        projectDescription = cachedProject.description || ''
      }
      // Same page-overrides-scope precedence as the online load path.
      if (cachedPage.daily_target) todayTarget = cachedPage.daily_target
      if (cachedPage.total_target) totalBuildingSF = cachedPage.total_target

      if (cachedPage.scale && scaleSelectRef.current) {
        scaleSelectRef.current.value = cachedPage.scale
        if (cachedPage.scale === 'custom' && customWrapRef.current) customWrapRef.current.style.display = 'flex'
      }

      // A page with a fully-downloaded tile pyramid never gets a sourceBlob
      // (cachePage() skips the flat-image fallback entirely once the pyramid
      // succeeds) — so a cached tile pyramid has to be tried, and only falls
      // through to the flat-image path below, before the old "sourceBlob or
      // bust" check would otherwise wrongly report this page as not cached.
      let usedTiledViewer = false
      if (cachedPage.tileMeta) {
        try {
          const tileRecords = await getCachedTilesForPage(cachedPage.id)
          if (!tileRecords.length) throw new Error('No cached tiles found for this page')
          uzShow('', 'Loading floor plan…', 'Loading offline deep-zoom tiles…')

          // Identical overlay-scale cap to the online tiled path (see
          // init()) — every session's hl/pen canvas is sized 1:1 to this
          // placeholder, not to the tile pyramid's full resolution, so
          // offline viewing can't reopen the iPad memory-crash risk that
          // cap exists to prevent.
          const OVERLAY_MAX_DIM = 2048
          osdOverlayScale = Math.min(1, OVERLAY_MAX_DIM / Math.max(cachedPage.tileMeta.width, cachedPage.tileMeta.height))
          const placeholderImg = {
            width: Math.round(cachedPage.tileMeta.width * osdOverlayScale),
            height: Math.round(cachedPage.tileMeta.height * osdOverlayScale),
          }
          addPage(placeholderImg, cachedPage.name, 72 * TILE_BASE_SCALE * osdOverlayScale, cachedPage.tileMeta, null)
          activePage.unitOfMeasure = cachedPage.unit_of_measure || 'SF'
          activePage.dailyTarget = cachedPage.daily_target || 0
          activePage.totalTarget = cachedPage.total_target || 0
          applyUnitLabels()
          setupOsdViewer(buildOfflineTileSource(cachedPage.tileMeta, tileRecords))
          usedTiledViewer = true
        } catch (e) {
          console.warn('[Canvas] Offline tile pyramid unavailable, falling back to a flat cached image:', e)
        }
      }

      if (!usedTiledViewer) {
        if (!cachedPage.sourceBlob) {
          uzShow('', 'No floor plan cached', 'Connect once to download this sheet for offline use')
          return
        }

        let img
        try {
          const RENDER_SCALE = (isIPad || isSafari) ? Math.min(1.5, DPR) : Math.max(3.0, DPR * 1.5)
          const blobUrl = URL.createObjectURL(cachedPage.sourceBlob)
          try {
            if (cachedPage.sourceIsPdf) {
              const pdfjsLib = await import('pdfjs-dist')
              const { default: pdfWorkerUrl } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
              pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
              const pdfDoc = await pdfjsLib.getDocument({ url: blobUrl, withCredentials: false }).promise
              const page = await pdfDoc.getPage(1)
              const viewport = page.getViewport({ scale: RENDER_SCALE })
              const offscreen = document.createElement('canvas')
              offscreen.width = viewport.width; offscreen.height = viewport.height
              await page.render({ canvasContext: offscreen.getContext('2d'), viewport }).promise
              img = offscreen
            } else {
              img = new Image()
              // Reject with a real Error, not the raw load-failure event —
              // an event object has no .message, which made this show a
              // useless generic "Check console for details" with nothing
              // console-visible on an iPad anyway.
              await new Promise((resolve, reject) => {
                img.onload = resolve
                img.onerror = () => reject(new Error('Failed to decode the cached image file'))
                img.src = blobUrl
              })
            }
          } finally {
            URL.revokeObjectURL(blobUrl)
          }
        } catch (e) {
          console.error('[Canvas] Failed to render cached floor plan:', e)
          const kind = cachedPage.sourceIsPdf ? 'PDF' : 'image'
          uzShow('', 'Failed to load offline copy', `${kind} render error: ${e?.message || String(e) || 'unknown'}`)
          return
        }

        // Same iPad memory cap as the online path — every downstream canvas
        // (live draw layers, session composites) is sized 1:1 to this image.
        if (isIPad || isSafari) {
          const MAX_DIM = 4096
          if (img.width > MAX_DIM || img.height > MAX_DIM) {
            const scale = MAX_DIM / Math.max(img.width, img.height)
            const scaled = document.createElement('canvas')
            scaled.width = Math.round(img.width * scale); scaled.height = Math.round(img.height * scale)
            scaled.getContext('2d').drawImage(img, 0, 0, scaled.width, scaled.height)
            img = scaled
          }
        }

        addPage(img, cachedPage.name, cachedPage.ppi)
        activePage.unitOfMeasure = cachedPage.unit_of_measure || 'SF'
        activePage.dailyTarget = cachedPage.daily_target || 0
        activePage.totalTarget = cachedPage.total_target || 0
        applyUnitLabels()
      }

      if (cachedPage.pixels_per_foot && cachedPage.calibrated) {
        activePage.ppf = cachedPage.pixels_per_foot
        activePage.calibrated = true
        if (calibInfoRef.current) { calibInfoRef.current.style.display = 'inline'; calibInfoRef.current.textContent = 'Calibrated: ' + activePage.ppf.toFixed(1) + ' px/ft' }
      }

      for (const cs of (cachedPage.sessions || [])) {
        const session = await cachedSessionToObject(cs, activePage)
        if (session) activePage.sessions.push(session)
      }

      invalidateSessions()
      redrawAll(); renderSessions(); updateSF(); updateProgressBar(); saveDayToHistory()
      uzShow('', 'Offline', 'Viewing a downloaded copy — new markup will sync once you have a connection')
      setTimeout(() => { if (uz && !uz.classList.contains('hidden')) uz.classList.add('hidden') }, 2500)

      try {
        draftInterval = setInterval(saveDraft, 30000)
      } catch (e) {
        console.error('[Canvas] Draft interval start error (offline):', e)
      }
    }

    // ── INIT ──────────────────────────────────────────────────────────────────
    async function init() {
      const uz = uploadZoneRef.current
      function uzShow(icon, title, sub) {
        uz.innerHTML = `<div class="ct-upload-box"><div class="ct-upload-icon">${icon}</div><div class="ct-upload-title">${title}</div><div class="ct-upload-sub">${sub}</div></div>`
        uz.classList.remove('hidden')
      }

      uzShow('', 'Loading…', 'Fetching page data…')

      // This used to have no error handling at all — a thrown network
      // error here (init() is called fire-and-forget, nothing downstream
      // catches it) was an unhandled promise rejection, leaving the
      // "Loading…" placeholder stuck forever with no indication why. Now
      // falls back to an offline-downloaded copy of this page (see
      // src/lib/offlineCache.js) when one exists.
      let pg, project
      try {
        // Fetch user profile for session default name
        const { data: prof, error: profErr } = await supabase.from('profiles').select('full_name, avatar_color, role, organization_id').eq('id', user.id).single()
        if (profErr) throw profErr
        userProfile = prof
        setCanvasProfile(prof)

        const { data: pgData, error: pgErr } = await supabase.from('pages').select('*').eq('id', pageId).single()
        if (pgErr || !pgData) throw pgErr || new Error('Page not found')
        pg = pgData

        dbProjectId = pg.project_id
        if (pageTitleRef.current) pageTitleRef.current.textContent = pg.name

        // Load project target and apply it before the progress bar renders
        const { data: projectData, error: projErr } = await supabase
          .from('projects')
          .select('name, description, daily_sf_target, total_sf_target, cost, job_id, lunch_break_minutes')
          .eq('id', pg.project_id)
          .single()
        if (projErr) throw projErr
        project = projectData
      } catch (err) {
        if (isNetworkError(err)) {
          console.warn('[Canvas] Could not reach the network loading this sheet — trying offline cache:', err)
          const cached = await getCachedPage(pageId)
          if (cached) { await initFromCache(cached); return }
          uzShow('', 'No connection', "This sheet hasn't been downloaded for offline use yet — connect once to enable it.")
          return
        }
        console.error('[Canvas] Failed to load page data:', err)
        uzShow('', 'Page not found', 'Please go back and try again')
        return
      }

      if (project?.daily_sf_target) {
        todayTarget = project.daily_sf_target
      }
      if (project?.total_sf_target) {
        totalBuildingSF = project.total_sf_target
      }
      // A target set on the page itself (Sheet Settings) always wins over
      // the scope's own target — same override precedence as
      // ScopeDetail.jsx's effectiveDailyTarget (manual overrides
      // tag-derived), just one level up: page overrides scope.
      if (pg.daily_target) {
        todayTarget = pg.daily_target
      }
      if (pg.total_target) {
        totalBuildingSF = pg.total_target
      }
      if (project?.cost) {
        projectCost = project.cost
      }
      projectName = project?.name || ''
      projectDescription = project?.description || ''
      lunchBreakMinutes = project?.lunch_break_minutes || 0
      // Best-effort, separate from the project fetch above so a hiccup here
      // (or a job_id that doesn't resolve) can never take down the whole
      // sheet load — the Sheet Report title just falls back to the scope's
      // own name (see lastReportData's `label` below) if this comes back empty.
      if (project?.job_id) {
        try {
          const { data: jobData } = await supabase.from('jobs').select('name, organizations(plan, unlimited_until)').eq('id', project.job_id).single()
          jobName = jobData?.name || ''
          jobId = project.job_id
          jobPlan = jobData?.organizations?.plan || null
          orgUnlimitedUntil = jobData?.organizations?.unlimited_until || null
        } catch (err) {
          console.warn('[Canvas] Could not load parent job name for Sheet Report:', err)
        }
      }
      // Best-effort, same reasoning — a plain, unembedded query (rather
      // than piggybacking organizations(logo_url) onto the profile fetch
      // above) so this can never take the whole page load down with it;
      // the Sheet Report just shows no logo if this fails. org-logos is a
      // public bucket (see supabase-migration-org-logo.sql), so this is a
      // plain public URL — no signing needed.
      if (userProfile?.organization_id) {
        try {
          const { data: orgData } = await supabase.from('organizations').select('logo_url').eq('id', userProfile.organization_id).single()
          if (orgData?.logo_url) {
            orgLogoUrl = supabase.storage.from('org-logos').getPublicUrl(orgData.logo_url).data?.publicUrl || null
          }
        } catch (err) {
          console.warn('[Canvas] Could not load company logo for Sheet Report:', err)
        }
      }
      // Best-effort, same reasoning — a sheet with no tags attached (Sheet
      // Settings, ScopeDetail.jsx) just gets no category picker/filter at
      // all, same as before this existed.
      try {
        const { data: tagRows } = await supabase.from('page_tags').select('tags(*)').eq('page_id', pageId)
        pageTags = (tagRows || []).map(r => r.tags).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name))
      } catch (err) {
        console.warn('[Canvas] Could not load page tags for category tracking:', err)
      }
      renderCategoryTagsUI()

      const savedPPF = pg.pixels_per_foot || null
      const savedCalibrated = pg.calibrated || false
      console.log('[Canvas] Loaded page calibration:', { savedPPF: pg.pixels_per_foot, savedCalibrated: pg.calibrated, scale: pg.scale })

      // Resolved fresh on every page open — floor_plan_url is a bare Storage
      // path now (the bucket is private), so there's no public URL to fall
      // back to. pg.floor_plan_url itself (unresolved) is what gets handed
      // to addPage below as sourceUrl, for report generation to re-resolve
      // much later rather than reusing this now-signed one past its expiry.
      const url = await resolveStorageUrl(pg.floor_plan_url)

      if (!url) { uzShow('', 'No floor plan loaded', 'Upload a floor plan from the project page'); return }

      uzShow('', 'Loading floor plan…', 'Rendering image…')

      try {
        if (pg.tile_meta) {
          // Tiled page: use the deep-zoom viewer on every device, not just
          // iPad. Desktop's flat-image path (the `else` branch below) draws
          // the ENTIRE base image fresh on every single zoom/pan frame, at
          // up to ~4.5x DPR — every zoom/pan step was repainting a canvas
          // with several times more pixels than iPad's capped flat-image
          // fallback ever had to, which is exactly what made desktop zoom
          // and tool use noticeably laggier than iPad rather than faster as
          // originally assumed here. OSD only ever draws the tiles actually
          // visible at the current zoom level regardless of device, so this
          // fixes that instead of trading it off against sharpness — every
          // zoom/pan/pinch/pan helper and the report-snapshot path
          // (buildSheetSnapshot/renderFloorPlanBase) already branch on
          // activePage.tileMeta/osdViewer, not isIPad, so there was nothing
          // iPad-specific left to change to make this safe on desktop too.
          console.log('[Canvas] floor plan load path: TILED (OpenSeadragon)', pg.tile_meta)
          uzShow('', 'Loading floor plan…', 'Loading deep-zoom tiles…')

          if (pg.scale && scaleSelectRef.current) {
            scaleSelectRef.current.value = pg.scale
            if (pg.scale === 'custom' && customWrapRef.current) customWrapRef.current.style.display = 'flex'
          }

          // Critical: liveHlCanvas/livePenCanvas/sessionsHL etc. are all sized
          // 1:1 to activePage.image, same as a non-tiled page — tile_meta's
          // raw dimensions (generated at TILE_BASE_SCALE=4, uncapped) are far
          // beyond iOS Safari's canvas area ceiling, the exact class of crash
          // capped elsewhere in this file. Overlay canvases stay capped to
          // OVERLAY_MAX_DIM regardless of the tile pyramid's own resolution —
          // OSD_OVERLAY_SCALE below converts activePage.zoom into this
          // smaller space so drawing/calibration coordinates stay correct.
          // Every session on a page keeps its own hlCanvas+penCanvas resident
          // at this size for as long as the page is open (see
          // loadSessionsFromSupabase) — on a heavily-marked-up sheet at the
          // old 4096 cap (~48MB/canvas), that grows unbounded and crashes
          // iOS Safari (confirmed on Hendrix/Building 1 at 11 sessions,
          // ~1GB+). 2048 (~12MB/canvas) buys real headroom for now; the real
          // fix (bounding memory regardless of session count, independent of
          // this constant) is a separate, more carefully-tested change.
          const OVERLAY_MAX_DIM = 2048
          osdOverlayScale = Math.min(1, OVERLAY_MAX_DIM / Math.max(pg.tile_meta.width, pg.tile_meta.height))
          const placeholderImg = {
            width: Math.round(pg.tile_meta.width * osdOverlayScale),
            height: Math.round(pg.tile_meta.height * osdOverlayScale),
          }
          addPage(placeholderImg, pg.name, 72 * TILE_BASE_SCALE * osdOverlayScale, pg.tile_meta, pg.floor_plan_url)
          activePage.unitOfMeasure = pg.unit_of_measure || 'SF'
          activePage.dailyTarget = pg.daily_target || 0
          activePage.totalTarget = pg.total_target || 0
          applyUnitLabels()
          setupOsdViewer(buildTileSource(pg.tile_meta))
        } else {
        const isPdf = /\.pdf($|\?)/i.test(url) || url.toLowerCase().includes('.pdf')
        console.log('[Canvas] floor plan load path:', pg.cached_image_url ? 'CACHED PNG' : isPdf ? 'PDF RENDER' : 'IMAGE')
        let img, ppi = null

        if (pg.cached_image_url) {
          // Use cached PNG render — skips PDF.js entirely
          uzShow('', 'Loading floor plan…', 'Loading cached image…')
          const cachedUrl = await resolveStorageUrl(pg.cached_image_url)
          if (!cachedUrl) throw new Error('Could not access the cached floor plan render.')
          img = new Image()
          await new Promise((resolve, reject) => {
            img.onload = resolve; img.onerror = reject
            img.crossOrigin = 'anonymous'; img.src = cachedUrl
          })
          ppi = pg.ppi || 72 * Math.max(3.0, DPR * 1.5)
        } else if (isPdf) {
          uzShow('', 'Loading floor plan…', 'Rendering PDF…')
          let RENDER_SCALE = (isIPad || isSafari) ? Math.min(1.5, DPR) : Math.max(3.0, DPR * 1.5)
          const pdfjsLib = await import('pdfjs-dist')
          const { default: pdfWorkerUrl } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
          pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
          const pdfDoc = await pdfjsLib.getDocument({ url, withCredentials: false }).promise
          const page = await pdfDoc.getPage(1)
          // Some CAD/BIM exports (Revit, AutoCAD, Bluebeam) embed PDF
          // "layers" (optional content groups) that default to hidden per
          // the file's own /OCProperties — pdf.js honors that by default
          // unless told otherwise, which can render an entire sheet
          // completely blank (no error at all) if its actual drawing
          // content happens to live on a layer the export marked off. A
          // floor plan should always show everything on it regardless of
          // the exporting software's own default layer state.
          const ocgConfig = await pdfDoc.getOptionalContentConfig()
          for (const [groupId] of ocgConfig) ocgConfig.setVisibility(groupId, true)
          let viewport = page.getViewport({ scale: RENDER_SCALE })
          // iOS Safari silently renders a canvas BLANK — no exception, no
          // console error — once its area gets too large (informally,
          // ~4096x4096/16.7M px is the commonly-hit ceiling). A full-size
          // architectural sheet (e.g. 36x48 = ANSI E1) clears that easily at
          // RENDER_SCALE 1.5 (3888x5184, ~20M px), unlike a 24x36 sheet
          // (~10M px) or smaller, which is why this only ever showed up on
          // the bigger sheets. The MAX_DIM downscale below (isIPad/isSafari)
          // runs AFTER page.render() already happened, which is too late if
          // the render itself came back blank — clamping the viewport
          // BEFORE rendering keeps pdf.js's own draw call safely inside that
          // ceiling from the start instead.
          if (isIPad || isSafari) {
            const MAX_RENDER_DIM = 4096
            if (viewport.width > MAX_RENDER_DIM || viewport.height > MAX_RENDER_DIM) {
              RENDER_SCALE *= MAX_RENDER_DIM / Math.max(viewport.width, viewport.height)
              viewport = page.getViewport({ scale: RENDER_SCALE })
            }
          }
          ppi = 72 * RENDER_SCALE
          const offscreen = document.createElement('canvas')
          offscreen.width = viewport.width; offscreen.height = viewport.height
          await page.render({ canvasContext: offscreen.getContext('2d'), viewport, optionalContentConfigPromise: Promise.resolve(ocgConfig) }).promise
          img = offscreen
        } else {
          img = new Image()
          await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url })
        }

        // Keep the shared Storage cache (below) at whatever quality was just
        // loaded/rendered — only the local addPage() copy gets downscaled for
        // iPad, so a future desktop viewer never inherits an iPad-shrunk cache.
        const fullResImg = img

        // iPad/Safari has a much tighter per-tab memory ceiling than desktop.
        // Every downstream canvas (live draw layers, session composites) is
        // sized 1:1 to this image, so keeping it small here is what actually
        // keeps drawing and session compositing from crashing the tab.
        if (isIPad || isSafari) {
          const MAX_DIM = 4096
          if (img.width > MAX_DIM || img.height > MAX_DIM) {
            const scale = MAX_DIM / Math.max(img.width, img.height)
            const scaled = document.createElement('canvas')
            scaled.width = Math.round(img.width * scale)
            scaled.height = Math.round(img.height * scale)
            scaled.getContext('2d').drawImage(img, 0, 0, scaled.width, scaled.height)
            img = scaled
            if (ppi) ppi = ppi * scale
            console.log('[Canvas] iPad: downscaled image to', scaled.width, 'x', scaled.height)
          }
        }

        // Restore scale dropdown to saved state before addPage reads it
        if (pg.scale && scaleSelectRef.current) {
          scaleSelectRef.current.value = pg.scale
          if (pg.scale === 'custom' && customWrapRef.current) {
            customWrapRef.current.style.display = 'flex'
          }
        }

        addPage(img, pg.name, ppi, null, pg.floor_plan_url)
        activePage.unitOfMeasure = pg.unit_of_measure || 'SF'
        activePage.dailyTarget = pg.daily_target || 0
        activePage.totalTarget = pg.total_target || 0
        applyUnitLabels()

        // Cache PDF render as PNG for faster future loads
        if (isPdf && !pg.cached_image_url) {
          try {
            const blob = await new Promise(resolve => fullResImg.toBlob(resolve, 'image/png'))
            const cachePath = `${dbProjectId}/cache_${pageId}.png`
            const { error: upErr } = await supabase.storage
              .from('floor-plans')
              .upload(cachePath, blob, { upsert: true, contentType: 'image/png' })
            if (!upErr) {
              await supabase.from('pages').update({ cached_image_url: cachePath }).eq('id', pageId)
              console.log('[Canvas] PDF cached as PNG:', cachePath)
            }
          } catch (e) {
            console.warn('[Canvas] Cache save failed:', e)
          }
        }
        }

        if (savedPPF && savedCalibrated) {
          // pixels_per_foot is an absolute measurement taken against whatever
          // resolution the image was loaded at when calibrated. If this device
          // loaded the image at a different resolution (e.g. an iPad-downscaled
          // copy vs. the full-res PC render), applying it unscaled gives wrong
          // SF — rescale by the ratio of current-session ppi to calibration-time
          // ppi when we have both on record.
          const savedPPI = pg.ppi || null
          activePage.ppf = (savedPPI && activePage.ppi)
            ? savedPPF * (activePage.ppi / savedPPI)
            : savedPPF
          activePage.calibrated = true
          console.log('[Canvas] Applying calibration:', { savedPPF, savedPPI, currentPPI: activePage.ppi, appliedPPF: activePage.ppf })
          if (calibInfoRef.current) { calibInfoRef.current.style.display = 'inline'; calibInfoRef.current.textContent = 'Calibrated: ' + activePage.ppf.toFixed(1) + ' px/ft' }
        }

      } catch (err) {
        if (isNetworkError(err)) {
          // Signal dropped between the earlier page/project fetch and
          // actually downloading the floor plan file/tiles — same offline
          // fallback as above.
          console.warn('[Canvas] Could not reach the network rendering this sheet — trying offline cache:', err)
          const cached = await getCachedPage(pageId)
          if (cached) { await initFromCache(cached); return }
          uzShow('', 'No connection', "This sheet hasn't been downloaded for offline use yet — connect once to enable it.")
          return
        }
        console.error('[Canvas] Init error:', err, err?.stack)
        uzShow('', 'Failed to load floor plan', err.message || 'Check console for details')
        return
      }

      // Sessions, draft, and realtime run outside the floor plan try/catch
      // so errors here never trigger the "Failed to load floor plan" overlay
      try {
        console.log('[Canvas] About to load sessions, activePage:', activePage?.id, 'image size:', activePage?.image?.width, 'x', activePage?.image?.height)
        await paintCachedSessionsForInstantFeedback()
        await loadSessionsFromSupabase()
      } catch (err) {
        console.error('[Canvas] Session load error:', err, err?.stack)
      }

      try {
        loadDraft()
      } catch (err) {
        console.error('[Canvas] Draft load error:', err, err?.stack)
      }

      try {
        draftInterval = setInterval(saveDraft, 30000)
        startRealtime()
      } catch (err) {
        console.error('[Canvas] Realtime start error:', err, err?.stack)
      }
    }

    // ── INIT COLOR GRIDS ──────────────────────────────────────────────────────
    const cgEl = colorGridRef.current; cgEl.innerHTML = ''
    COLORS.forEach(col => {
      const d = document.createElement('div')
      d.className = 'ct-cc' + (col === activeColor ? ' sel' : '')
      d.style.background = col; d.dataset.c = col
      if (col === '#ffffff') d.style.borderColor = '#555'
      if (col === '#000000') d.style.borderColor = '#888' // visible against the dark theme's near-black sidebar too
      // Without this, clicking a swatch while a text box is open for
      // editing would shift focus off the <textarea> first — triggering
      // its blur handler (commitTextLabel) and closing the editor — before
      // the click itself ever reached pickColor. Blocking mousedown's
      // default focus change keeps the textarea (and its selection) intact
      // through the click, so recoloring the text you're typing doesn't
      // boot you out of it.
      d.addEventListener('mousedown', e => e.preventDefault())
      d.addEventListener('click', () => pickColor(col))
      cgEl.appendChild(d)
    })
    const ccEl = ctxColorsRef.current; ccEl.innerHTML = ''
    COLORS.forEach((col, i) => {
      const d = document.createElement('div')
      d.className = 'ct-ctx-cc' + (col === activeColor ? ' sel' : '')
      d.style.background = col
      if (col === '#ffffff') d.style.borderColor = '#555'
      if (col === '#000000') d.style.borderColor = '#888' // visible against the dark theme's near-black sidebar too
      d.addEventListener('click', () => {
        activeColor = col; pickColor(col)
        ccEl.querySelectorAll('.ct-ctx-cc').forEach(c => c.classList.remove('sel'))
        d.classList.add('sel')
        if (tool === 'erase') setTool(prevTool)
        closeCtxMenu()
      })
      ccEl.appendChild(d)
    })
    const ecEl = editColorsRef.current; ecEl.innerHTML = ''
    COLORS.forEach(col => {
      const d = document.createElement('div')
      d.className = 'ct-modal-cc'; d.style.background = col; d.dataset.c = col
      if (col === '#ffffff') d.style.borderColor = '#555'
      if (col === '#000000') d.style.borderColor = '#888' // visible against the dark theme's near-black sidebar too
      d.addEventListener('click', () => { ecEl.querySelectorAll('.ct-modal-cc').forEach(x => x.classList.remove('sel')); d.classList.add('sel') })
      ecEl.appendChild(d)
    })

    restoreFooter()

    // Foreman doesn't render the Scale group at all (see the JSX below) —
    // these three refs are null for that role, and this setup effect runs
    // unconditionally regardless of who's viewing, so an unguarded
    // addEventListener here threw immediately and crashed the entire page
    // for Foreman specifically (nothing else in this file skips this null
    // check — every other scaleSelectRef/cNumerRef/cDenomRef access already
    // does, per the comment on the Scale group's conditional render).
    if (scaleSelectRef.current) scaleSelectRef.current.addEventListener('change', onScaleChange)
    if (cNumerRef.current) cNumerRef.current.addEventListener('input', applyCustomScale)
    if (cDenomRef.current) cDenomRef.current.addEventListener('input', applyCustomScale)
    brushRangeRef.current.addEventListener('input', updateBrush)
    ctxBrushRef.current.addEventListener('input', e => ctxBrushChange(e.target.value))

    textInputRef.current.addEventListener('blur', commitTextLabel)
    textInputRef.current.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitTextLabel() }
      else if (e.key === 'Escape') { e.preventDefault(); cancelTextLabel() }
      e.stopPropagation()
    })

    drawEl.addEventListener('mousedown', onDown)
    drawEl.addEventListener('mousemove', onMove)
    drawEl.addEventListener('mouseleave', onLeave)
    drawEl.addEventListener('wheel', onWheel, {passive: false})
    drawEl.addEventListener('contextmenu', e => { e.preventDefault(); if (!activePage) return; openCtxMenu(e.clientX, e.clientY) })
    drawEl.addEventListener('touchstart', onTouchStart, {passive: false})
    drawEl.addEventListener('touchmove', onTouchMove, {passive: false})
    drawEl.addEventListener('touchend', onTouchEnd, {passive: false})
    drawEl.addEventListener('touchcancel', onTouchEnd, {passive: false})
    // Safari's legacy gesture events drive the OS-level pinch-to-zoom-page
    // gesture independently of touch events — block them so our own pinch
    // handling in onTouchMove isn't fighting the browser for the gesture.
    drawEl.addEventListener('gesturestart', onGesturePrevent)
    drawEl.addEventListener('gesturechange', onGesturePrevent)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        stopEdgePan()
        if (calibrating) { cancelCalib(); return }
        if (tool === 'rect' && activeRect) {
          activeRect = null; rectHandle = null
          drawActiveRectPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        }
        if (tool === 'poly' && activePoly) {
          activePoly = null; polyDragMode = null; polyVertexIdx = null
          drawActivePolyPreview(); updateSFDisplay(); updateUnsaved(checkHasLiveContent())
        }
        if (tool === 'lf' && activeLFLine) {
          activeLFLine = null; lfDragMode = null; lfVertexIdx = null
          drawActiveLFPreview(); updateUnsaved(checkHasLiveContent())
        }
        return
      }

      // Desktop keyboard shortcuts. Never fire while the user is actually
      // typing somewhere (a session name, a calibration value, a search
      // box, ...) — a bare letter key doing something destructive mid-typing
      // (e.g. hitting 'e' while naming a session "Entryway" and suddenly
      // switching to Erase) would be exactly the kind of thing that erodes
      // trust in a tool. Ctrl/Cmd combos are still safe to allow through
      // even while typing, since a real text field would already consume
      // its own native ctrl+S/Z/H before this ever needs to react — but
      // checking isTyping first for all of it keeps this one rule simple.
      const activeEl = document.activeElement
      const isTyping = !!activeEl && (
        activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT' || activeEl.isContentEditable
      )
      if (isTyping || !activePage) return

      // Ctrl on Windows/Linux, Cmd on Mac — checking both rather than only
      // the literal "Ctrl" so this works the way a Mac user actually
      // expects. (Cmd+H specifically is swallowed by macOS itself before
      // any web page ever sees it — Ctrl+H is the one that's actually
      // reachable in-browser on a Mac, which is a reason to keep both keys
      // recognized here rather than picking just one.)
      const mod = e.ctrlKey || e.metaKey
      if (mod) {
        const k = e.key.toLowerCase()
        if (k === 'z') { e.preventDefault(); undoLast(); return }
        if (k === 's') { e.preventDefault(); saveSession(); return }
        if (k === 'h') { e.preventDefault(); openHistory(); return }
        if (k === 'c') { e.preventDefault(); copyActiveShape(); return }
        if (k === 'v') { e.preventDefault(); pasteShape(); return }
        return
      }

      // Delete a whole text box without opening it — only reachable while
      // hovering one (textEditId is null here since isTyping already
      // guarded out a focused <textarea> above, so this never fights with
      // deleting a character while actually typing).
      if ((e.key === 'Delete' || e.key === 'Backspace') && tool === 'text' && hoveredTextBoxId != null) {
        e.preventDefault(); deleteTextBox(hoveredTextBoxId); return
      }

      // Bare-letter tool shortcuts — no modifier, so only reachable when
      // nothing editable has focus (guarded above).
      switch (e.key.toLowerCase()) {
        case 'h': setTool('highlight'); break
        case 'r': setTool('rect'); break
        case 'p': setTool('poly'); break
        case 'c': setTool('count'); break
        // Pen's natural letter (P) is already Polygon's — using B (brush)
        // instead, since Pen is a freehand pixel brush here, not a vector
        // tool. Easy to remap if a different letter is wanted.
        case 'b': setTool('pen'); break
        case 'l': setTool('lf'); break
        case 'e': setTool('erase'); break
        case 't': setTool('text'); break
      }
    })
    window.addEventListener('resize', onResize)
    document.addEventListener('click', e => {
      if (ctxMenuRef.current?.style.display === 'block' && !ctxMenuRef.current.contains(e.target)) closeCtxMenu()
    })
    if (editModalRef.current) editModalRef.current.addEventListener('click', e => { if (e.target === editModalRef.current) closeEditModal() })
    if (histModalRef.current) histModalRef.current.addEventListener('click', e => { if (e.target === histModalRef.current) closeHistory() })
    if (saveModalRef.current) saveModalRef.current.addEventListener('click', e => { if (e.target === saveModalRef.current) closeSaveModal() })
    if (reportSetupModalRef.current) reportSetupModalRef.current.addEventListener('click', e => { if (e.target === reportSetupModalRef.current) closeReportSetup() })

    api.current = {
      setTool, startCalib, cancelCalib,
      doZoom, resetView, onResize,
      openHistory, closeHistory, calPrevMonth, calNextMonth, closeDailyReport, printDailyReportPDF,
      openReportSetup, closeReportSetup, setReportScope, renderReportSessionList, generateSheetReport,
      closeEditModal, saveEdit, startPaintEdit,
      cancelSessionEdit, commitSessionEdit,
      closeSaveModal, confirmSaveSession,
      handleSavePhotoPick, handleEditPhotoPick,
      ctxSetTool,
      updateEditTotalHours, updateSaveTotalHours,
      handleEditTotalHoursInput, handleSaveTotalHoursInput,
    }

    init()

    // Offline sync: catch up on anything queued from a previous visit as
    // soon as this page opens (in case the device already has a connection
    // now), retry whenever the browser reports coming back online, and
    // poll periodically too — iOS Safari doesn't always fire the 'online'
    // event reliably, and cellular signal can come and go without a clean
    // transition either way.
    runOfflineSync()
    window.addEventListener('online', runOfflineSync)
    const offlineSyncInterval = setInterval(runOfflineSync, 30000)

    return () => {
      cancelAnimationFrame(rafId)
      cancelAnimationFrame(edgePanRafId)
      if (textLongPressTimer) clearTimeout(textLongPressTimer)
      clearInterval(draftInterval)
      clearInterval(offlineSyncInterval)
      window.removeEventListener('online', runOfflineSync)
      if (osdViewer) osdViewer.destroy()
      if (realtimeSub) supabase.removeChannel(realtimeSub)
      drawEl.removeEventListener('mousedown', onDown)
      drawEl.removeEventListener('mousemove', onMove)
      drawEl.removeEventListener('mouseleave', onLeave)
      drawEl.removeEventListener('wheel', onWheel)
      drawEl.removeEventListener('touchstart', onTouchStart)
      drawEl.removeEventListener('touchmove', onTouchMove)
      drawEl.removeEventListener('touchend', onTouchEnd)
      drawEl.removeEventListener('touchcancel', onTouchEnd)
      drawEl.removeEventListener('gesturestart', onGesturePrevent)
      drawEl.removeEventListener('gesturechange', onGesturePrevent)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('resize', onResize)
      const toast = document.getElementById('ct-toast')
      if (toast) toast.remove()
    }
  }, [pageId, user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Collapsing the sidebar changes the floor plan area's actual pixel
  // width — the drawing canvases and the OpenSeadragon viewer both size
  // themselves off that, and only recalculate on a real window 'resize'
  // event otherwise, which a CSS-only sidebar toggle never fires.
  useEffect(() => {
    api.current?.onResize?.()
  }, [sidebarCollapsed])

  return (
    <div className="ct-page-root">

      <div className="ct-header">
        <button className="ct-hbtn" onClick={() => navigate(-1)} style={{flexShrink:0}}>← Back</button>
        <div className="ct-hdiv" />
        <span ref={pageTitleRef} style={{fontSize:13,fontWeight:700,color:'var(--ct-text)',whiteSpace:'nowrap',flexShrink:0}}>Loading…</span>
        <div className="ct-hdiv" />
        {/* Scale — hidden from Foreman entirely (not just read-only): the
            select is unmounted, not disabled, so a foreman can't touch it
            and accidentally throw off SF math for everyone. The imperative
            code already null-guards scaleSelectRef (onScaleChange,
            addPage's sv fallback, the saved-scale restore on page load),
            so a page still opens and reads at whatever scale it was saved
            at even with no select present. */}
        {headerProfile?.role !== 'foreman' && (
          <>
            <div className="ct-hgroup">
              <span className="ct-hlbl">Scale</span>
              <select ref={scaleSelectRef} className="ct-select" defaultValue="1:8">
                <option value="1:1">1" = 1"</option>
                <option value="1:32">1/32" = 1'</option>
                <option value="3:64">3/64" = 1'</option>
                <option value="1:16">1/16" = 1'</option>
                <option value="3:32">3/32" = 1'</option>
                <option value="1:8">1/8" = 1'</option>
                <option value="3:16">3/16" = 1'</option>
                <option value="1:4">1/4" = 1'</option>
                <option value="3:8">3/8" = 1'</option>
                <option value="1:2">1/2" = 1'</option>
                <option value="3:4">3/4" = 1'</option>
                <option value="1:0">1" = 1'</option>
                <option value="1.5:0">1-1/2" = 1'</option>
                <option value="custom">Custom…</option>
              </select>
            </div>
            <div ref={customWrapRef} style={{display:'none',alignItems:'center',gap:4}}>
              <input ref={cNumerRef} type="number" className="ct-num-input" defaultValue="1" min="0.001" step="0.125" style={{width:44}} />
              <span style={{color:'var(--ct-muted)',fontSize:12}}>" =</span>
              <input ref={cDenomRef} type="number" className="ct-num-input" defaultValue="1" min="0.001" step="1" style={{width:44}} />
              <span style={{color:'var(--ct-muted)',fontSize:12}}>'</span>
            </div>
            <div className="ct-hdiv" />
            <button ref={calibBtnRef} className="ct-hbtn" onClick={() => api.current.startCalib?.()}>Calibrate</button>
            <span ref={calibInfoRef} className="ct-calib-info" style={{display:'none'}} />
          </>
        )}
        <div className="ct-hdiv" />
        <div className="ct-stat-box">
          <div ref={hdrSessionRef} className="ct-stat-val" style={{color:'var(--ct-accent)'}}>0</div>
          <div ref={hdrSessionLblRef} className="ct-stat-lbl">Session SF</div>
        </div>
        <div className="ct-hdiv" />
        <div className="ct-stat-box">
          <div ref={hdrTotalRef} className="ct-stat-val">0</div>
          <div ref={hdrTotalLblRef} className="ct-stat-lbl">Total SF</div>
        </div>
        <div className="ct-hdiv" />
        <div className="ct-stat-box" style={{minWidth:55}}>
          <div ref={hdrPctRef} className="ct-stat-val" style={{color:'#3b82f6'}}>–</div>
          <div className="ct-stat-lbl">of target</div>
        </div>
        {/* "Showing" — which category(ies) the three stats to its left
            reflect; only shown once this page has tags (see
            renderCategoryTagsUI/applyCategoryFilterVisibility) */}
        <div className="ct-hdiv" />
        <div ref={hdrFilterBoxRef} className="ct-stat-box" style={{minWidth:70, display:'none'}}>
          <div ref={hdrFilterRef} className="ct-stat-val" style={{color:'#9ca3af', fontSize:12}}>All</div>
          <div className="ct-stat-lbl">showing</div>
        </div>
        <div style={{marginLeft:'auto',display:'flex',alignItems:'center',gap:8,flexShrink:0}}>
          {headerProfile && (
            <div style={{display:'flex',alignItems:'center',gap:8,cursor:'pointer'}} onClick={() => setShowProfile(true)}>
              <div style={{width:28,height:28,borderRadius:'50%',background:headerProfile.avatar_color||'#4ade80',display:'flex',alignItems:'center',justifyContent:'center',fontSize:11,fontWeight:700,color:'#000',flexShrink:0}}>
                {(headerProfile.full_name||user?.email||'U').charAt(0).toUpperCase()}
              </div>
              <span style={{fontSize:13,fontWeight:500,color:'var(--ct-text)',whiteSpace:'nowrap'}}>
                {headerProfile.full_name||user?.email?.split('@')[0]||'User'}
              </span>
            </div>
          )}
        </div>
      </div>
      {/* Total building progress — 4px strip below header */}
      <div style={{height:4,background:'var(--ct-track-blue)',flexShrink:0,overflow:'hidden'}}>
        <div ref={hdrProgressFillRef} style={{height:4,background:'#3b82f6',width:'0%',borderRadius:2,transition:'width 0.4s ease'}} />
      </div>

      {/* Category filter — only populated (and shown) when this page has tags attached */}
      <div ref={categoryFilterBarRef} className="ct-cat-bar" style={{display:'none'}} />

      <div style={{display:'flex',flex:1,overflow:'hidden',minHeight:0}}>

        <div ref={wrapRef} className="ct-canvas-wrap">

          <div ref={uploadZoneRef} className="ct-upload-zone hidden">
            <div className="ct-upload-box">
              <div className="ct-upload-icon"></div>
              <div className="ct-upload-title">Loading floor plan…</div>
              <div className="ct-upload-sub">Please wait…</div>
            </div>
          </div>

          {/* Unsaved changes badge */}
          <div ref={unsavedBadgeRef} style={{display:'none',position:'absolute',top:10,right:10,zIndex:20,alignItems:'center',gap:5,background:'rgba(250,204,21,0.15)',border:'1px solid rgba(250,204,21,0.4)',borderRadius:20,padding:'3px 10px',fontSize:11,fontWeight:600,color:'#facc15',pointerEvents:'none'}}>
            <span style={{width:6,height:6,borderRadius:'50%',background:'#facc15',display:'inline-block'}} />
            Unsaved
          </div>

          {/* Offline queue badge — saves/photos waiting for a connection */}
          <div ref={offlineBadgeRef} style={{display:'none',position:'absolute',top:44,right:10,zIndex:20,alignItems:'center',gap:5,background:'rgba(96,165,250,0.15)',border:'1px solid rgba(96,165,250,0.4)',borderRadius:20,padding:'3px 10px',fontSize:11,fontWeight:600,color:'#60a5fa',pointerEvents:'none'}}>
            <span style={{width:6,height:6,borderRadius:'50%',background:'#60a5fa',display:'inline-block'}} />
            <span ref={offlineBadgeTextRef}>Pending sync</span>
          </div>

          <div ref={osdContainerRef} className="ct-canvas ct-osd-viewer" />
          <canvas ref={planRef}  className="ct-canvas" />
          <canvas ref={hlRef}    className="ct-canvas" />
          <canvas ref={penRef}   className="ct-canvas" />
          <canvas ref={countRef} className="ct-canvas" />
          <canvas ref={drawRef}  className="ct-canvas ct-draw-canvas" />

          <div ref={cursorRingRef} className="ct-cursor-ring" />
          <textarea ref={textInputRef} className="ct-text-input" rows={1} spellCheck={false} />

          <div ref={zoomBarRef} className="ct-zoom-bar">
            <button className="ct-z-btn" onClick={() => api.current.doZoom?.(1.18)}>+</button>
            <button className="ct-z-btn" onClick={() => api.current.doZoom?.(0.847)} style={{fontSize:18,lineHeight:1}}>−</button>
            <button className="ct-z-btn" onClick={() => api.current.resetView?.()} style={{fontSize:10,fontWeight:700}}>FIT</button>
          </div>

          <div ref={calibStatusRef} className="ct-calib-status" />

          <div ref={editBannerRef} className="ct-editing-banner">
            <span ref={editBannerTxtRef}>Editing session</span>
            <button className="ct-cancel-edit-btn" onClick={() => api.current.cancelSessionEdit?.()}>Cancel</button>
          </div>

          <button
            className="ct-sb-toggle"
            onClick={() => setSidebarCollapsed(c => !c)}
            title={sidebarCollapsed ? 'Show tools' : 'Hide tools — full-screen the floor plan'}
          >
            {sidebarCollapsed ? '‹' : '›'}
          </button>
        </div>

        <div className={`ct-sidebar${sidebarCollapsed ? ' collapsed' : ''}${IS_IPAD ? ' ipad-fixed' : ''}`}>
          <div className="ct-sb-sec">
            <div className="ct-sb-ttl">Tool</div>
            <div className="ct-tool-row">
              <div ref={btnHlRef}    className="ct-tbtn"        title="Highlight (H)" onClick={() => api.current.setTool?.('highlight')}>Highlight</div>
              <div ref={btnRectRef}  className="ct-tbtn t-rect" title="Rectangle (R) — hold Shift for a square" onClick={() => api.current.setTool?.('rect')}>Rectangle</div>
              <div ref={btnPolyRef}  className="ct-tbtn"        title="Polygon (P) — hold Shift to snap 45°/90°" onClick={() => api.current.setTool?.('poly')}>Polygon</div>
            </div>
            <div className="ct-tool-row">
              <div ref={btnCountRef} className="ct-tbtn" title="Count (C)" onClick={() => api.current.setTool?.('count')}>Count</div>
              <div ref={btnTextRef}  className="ct-tbtn" title="Text (T)" onClick={() => api.current.setTool?.('text')}>Text</div>
              <div ref={btnLFRef}    className="ct-tbtn" title="Linear Ft (L) — hold Shift to snap 45°/90°" onClick={() => api.current.setTool?.('lf')}>Linear Ft</div>
            </div>
            <div className="ct-tool-row">
              <div ref={btnErRef}    className="ct-tbtn" title="Erase (E)" onClick={() => api.current.setTool?.('erase')}>Erase</div>
              <div ref={btnPenRef}   className="ct-tbtn" title="Pen (B)" onClick={() => api.current.setTool?.('pen')}>Pen</div>
            </div>
            <div className="ct-sb-ttl">Brush Size</div>
            <div className="ct-brush-row">
              <span className="ct-blbl">Size</span>
              <input ref={brushRangeRef} type="range" className="ct-brush-range" min="3" max="80" defaultValue="20" />
              <span ref={brushValRef} className="ct-bval">20</span>
            </div>
            <div className="ct-sb-ttl" style={{marginTop:10}}>Color</div>
            <div ref={colorGridRef} className="ct-color-grid" />
          </div>

          <div className="ct-progress-wrap">
            <div className="ct-progress-header">
              <span className="ct-progress-lbl">Daily Progress</span>
              <span className="ct-progress-nums"><span ref={totalSFsbRef}>0</span> / <span ref={targetDisplayRef}>0</span> <span ref={sbUnitSuffixRef}>SF</span></span>
            </div>
            <div className="ct-progress-bar-bg">
              <div ref={progressFillRef} className="ct-progress-bar-fill" style={{width:'0%'}} />
            </div>
          </div>

          <div className="ct-sessions-hdr">Sessions <span>(tap to isolate)</span></div>
          <div ref={sessionListRef} className="ct-sessions-wrap">
            <div ref={emptyMsgRef} className="ct-empty-msg">
              No sessions yet.<br />Highlight the plan,<br />then tap + Save.
            </div>
          </div>

          <div ref={footerRef} className="ct-sb-footer" />
        </div>
      </div>

      <div ref={ctxMenuRef} className="ct-ctx-menu">
        <div className="ct-ctx-title">Quick Pick</div>
        <div ref={ctxColorsRef} className="ct-ctx-colors" />
        <div className="ct-ctx-divider" />
        <div className="ct-ctx-title">Brush Size</div>
        <div className="ct-ctx-brush-row">
          <span className="ct-ctx-lbl">Size</span>
          <input ref={ctxBrushRef} type="range" min="3" max="80" defaultValue="20" style={{flex:1,accentColor:'#4ade80',cursor:'pointer'}} />
          <span ref={ctxBrushValRef} className="ct-ctx-val">20</span>
        </div>
        <div className="ct-ctx-divider" />
        <div className="ct-ctx-title">Tool</div>
        <div className="ct-ctx-tools">
          <div ref={ctxBtnHlRef}  className="ct-ctx-tbtn t-hl" onClick={() => api.current.ctxSetTool?.('highlight')}>Highlight</div>
          <div ref={ctxBtnPenRef} className="ct-ctx-tbtn"      onClick={() => api.current.ctxSetTool?.('pen')}>Pen</div>
          <div ref={ctxBtnErRef}  className="ct-ctx-tbtn"      onClick={() => api.current.ctxSetTool?.('erase')}>Erase</div>
        </div>
      </div>

      <div ref={editModalRef} className="ct-modal-overlay">
        <div className="ct-modal-box">
          <div className="ct-modal-title">Edit Session</div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Session Name</label>
            <input ref={editNameRef} className="ct-modal-input" type="text" placeholder="e.g. Zone A – Morning" />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Square Footage</label>
            <input ref={editSFRef} className="ct-modal-input" type="number" min="0" step="1" placeholder="SF" disabled title="Only changes from the actual painted markup — use Edit Markup" />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Linear Footage</label>
            <input ref={editLFRef} className="ct-modal-input" type="number" min="0" step="1" placeholder="LF" disabled title="Only changes from the actual painted markup — use Edit Markup" />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Count Items</label>
            <span ref={editCountRef} className="ct-modal-input" style={{ display: 'block', cursor: 'not-allowed', opacity: 0.5 }} title="Only changes from the actual placed markers — use Edit Markup">0 items</span>
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Date Performed</label>
            <input ref={editDateRef} className="ct-modal-input" type="date" />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Crew Size</label>
            <input ref={editCrewRef} className="ct-modal-input" type="number" min="0" step="1" placeholder="e.g. 3" onInput={() => api.current.updateEditTotalHours?.()} />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Hours Worked</label>
            <input ref={editHoursRef} className="ct-modal-input" type="number" min="0" step="0.25" placeholder="e.g. 4.5" onInput={() => api.current.updateEditTotalHours?.()} />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Total Hours</label>
            <input ref={editTotalHoursRef} className="ct-modal-input" type="number" min="0" step="0.25" placeholder="crew x hours"
              onInput={() => api.current.handleEditTotalHoursInput?.()} />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Color</label>
            <div ref={editColorsRef} className="ct-modal-colors" />
          </div>
          <div ref={editCategoryFieldRef} className="ct-modal-field" style={{ display: 'none' }}>
            <label className="ct-modal-lbl">Category</label>
            <select ref={editCategoryRef} className="ct-modal-input" />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Photos (optional)</label>
            <div ref={editPhotosRef} className="ct-modal-photos" />
            <input ref={editPhotoInputRef} type="file" accept="image/*" multiple style={{ display: 'none' }}
              onChange={e => api.current.handleEditPhotoPick?.(e)} />
            <div className="ct-modal-btn photo" onClick={() => editPhotoInputRef.current?.click()}>+ Add Photos</div>
          </div>
          <div className="ct-modal-row">
            <div className="ct-modal-btn" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={() => api.current.closeEditModal?.()}>Cancel</div>
            <div className="ct-modal-btn paint" onClick={() => api.current.startPaintEdit?.()}>Edit Markup</div>
            <div className="ct-modal-btn save" onClick={() => api.current.saveEdit?.()}>Save Changes</div>
          </div>
        </div>
      </div>

      <div ref={saveModalRef} className="ct-modal-overlay">
        <div className="ct-modal-box">
          <div className="ct-modal-title">Save Session</div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Session Name</label>
            <input ref={saveNameRef} className="ct-modal-input" type="text" placeholder="e.g. Zone A – Morning"
              onKeyDown={e => { if (e.key === 'Enter') api.current.confirmSaveSession?.() }} />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Date Performed</label>
            <input ref={saveDateRef} className="ct-modal-input" type="date" />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Crew Size (optional)</label>
            <input ref={saveCrewRef} className="ct-modal-input" type="number" min="0" step="1" placeholder="e.g. 3" onInput={() => api.current.updateSaveTotalHours?.()} />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Hours Worked (optional)</label>
            <input ref={saveHoursRef} className="ct-modal-input" type="number" min="0" step="0.25" placeholder="e.g. 4.5" onInput={() => api.current.updateSaveTotalHours?.()} />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Total Hours</label>
            <input ref={saveTotalHoursRef} className="ct-modal-input" type="number" min="0" step="0.25" placeholder="crew x hours"
              onInput={() => api.current.handleSaveTotalHoursInput?.()} />
          </div>
          <div ref={saveCategoryFieldRef} className="ct-modal-field" style={{ display: 'none' }}>
            <label className="ct-modal-lbl">Category</label>
            <select ref={saveCategoryRef} className="ct-modal-input" />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Photos (optional)</label>
            <div ref={savePhotosRef} className="ct-modal-photos" />
            <input ref={savePhotoInputRef} type="file" accept="image/*" multiple style={{ display: 'none' }}
              onChange={e => api.current.handleSavePhotoPick?.(e)} />
            <div className="ct-modal-btn photo" onClick={() => savePhotoInputRef.current?.click()}>+ Add Photos</div>
          </div>
          <div className="ct-modal-row">
            <div className="ct-modal-btn" onClick={() => api.current.closeSaveModal?.()}>Cancel</div>
            <div className="ct-modal-btn save" onClick={() => api.current.confirmSaveSession?.()}>Save Session</div>
          </div>
        </div>
      </div>

      <div ref={histModalRef} className="ct-cal-overlay">
        <div className="ct-cal-box">
          <div className="ct-cal-header">
            <div className="ct-cal-title">Daily History</div>
            <div className="ct-cal-nav">
              <button className="ct-cal-nav-btn" onClick={() => api.current.calPrevMonth?.()}>‹</button>
              <div ref={calMonthLblRef} className="ct-cal-month-lbl" />
              <button className="ct-cal-nav-btn" onClick={() => api.current.calNextMonth?.()}>›</button>
            </div>
            <button className="ct-cal-btn" onClick={() => api.current.closeHistory?.()}>Close</button>
          </div>
          <div className="ct-cal-body">
            <div className="ct-cal-left">
              <div className="ct-cal-grid-wrap">
                <div className="ct-cal-dow">
                  {['Su','Mo','Tu','We','Th','Fr','Sa'].map(d => <div key={d} className="ct-cal-dow-lbl">{d}</div>)}
                </div>
                <div ref={calGridRef} className="ct-cal-grid" />
              </div>
              <div ref={calDayPanelRef} className="ct-cal-day-panel">
                <div className="ct-cal-day-empty">Click a day to view details</div>
              </div>
            </div>
            <div className="ct-cal-right">
              <div className="ct-cal-chart-wrap">
                <div className="ct-cal-chart-title">Production per Day — last 30 days</div>
                <div ref={calBarsRef} className="ct-cal-bars" />
              </div>
              <div className="ct-cal-legend">
                <div className="ct-cal-legend-title">All Days Summary</div>
                <div ref={calLegendRef} />
              </div>
            </div>
          </div>
          <div className="ct-cal-footer">
            <button className="ct-cal-btn" onClick={() => api.current.openReportSetup?.()}>Report</button>
            <button className="ct-cal-btn" onClick={() => api.current.closeHistory?.()}>Done</button>
          </div>
        </div>
      </div>

      <div ref={reportSetupModalRef} className="ct-modal-overlay ct-modal-overlay-over-cal">
        <div className="ct-modal-box" style={{ width: 340 }}>
          <div className="ct-modal-title">Sheet Report</div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Scope</label>
            <div className="ct-modal-row" style={{ marginTop: 4 }}>
              <div ref={reportScopeDayBtnRef}   className="ct-modal-btn sel" onClick={() => api.current.setReportScope?.('day')}>Day</div>
              <div ref={reportScopeRangeBtnRef} className="ct-modal-btn"     onClick={() => api.current.setReportScope?.('range')}>Range</div>
              <div ref={reportScopeAllBtnRef}   className="ct-modal-btn"     onClick={() => api.current.setReportScope?.('all')}>All Time</div>
            </div>
          </div>
          <div ref={reportDayFieldRef} className="ct-modal-field">
            <label className="ct-modal-lbl">Date</label>
            {/* Blurring right after a date is picked closes the native
                calendar popup immediately — without this, picking a date
                leaves it open and the only way to dismiss it is tapping
                somewhere else on screen first, before the box can be
                tapped again for the next field. */}
            <input ref={reportDayInputRef} className="ct-modal-input" type="date"
              onChange={e => { e.target.blur(); api.current.renderReportSessionList?.() }} />
          </div>
          <div ref={reportRangeFieldRef} className="ct-modal-field" style={{ display: 'none' }}>
            <label className="ct-modal-lbl">From</label>
            <input ref={reportStartInputRef} className="ct-modal-input" type="date"
              onChange={e => { e.target.blur(); api.current.renderReportSessionList?.() }} />
            <label className="ct-modal-lbl" style={{ marginTop: 8 }}>To</label>
            <input ref={reportEndInputRef} className="ct-modal-input" type="date"
              onChange={e => { e.target.blur(); api.current.renderReportSessionList?.() }} />
          </div>
          <div className="ct-modal-field">
            <label className="ct-modal-lbl">Sessions to include</label>
            <div ref={reportSessionListRef} style={{ maxHeight: 220, overflowY: 'auto', marginTop: 4 }} />
          </div>
          <div className="ct-modal-row">
            <div className="ct-modal-btn" onClick={() => api.current.closeReportSetup?.()}>Cancel</div>
            <div ref={reportGenerateBtnRef} className="ct-modal-btn save" onClick={() => api.current.generateSheetReport?.()}>Generate Report</div>
          </div>
        </div>
      </div>

      <div ref={reportModalRef} className="ct-report-overlay">
        <div className="ct-report-box">
          <div className="ct-report-header">
            <div className="ct-report-hdr-title">Sheet Report</div>
            <div className="ct-report-hdr-btns">
              <button ref={printBtnRef} className="ct-cal-btn" onClick={() => api.current.printDailyReportPDF?.()}>Print / Save as PDF</button>
              <button className="ct-cal-btn" onClick={() => api.current.closeDailyReport?.()}>Close</button>
            </div>
          </div>
          <div ref={reportBodyRef} className="ct-report-body" />
        </div>
      </div>

      {showProfile && <ProfileModal onClose={() => setShowProfile(false)} />}
    </div>
  )
}
