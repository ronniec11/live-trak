// Duplicates a scope (a projects row) — its own settings, team, production-
// rate overrides, and every sheet's floor plan/calibration/tags — but
// deliberately NEVER any session (the actual markup/production data) and
// never a tiled sheet's deep-zoom pyramid. Built for "go back and redo a
// pass on the same drawings" (e.g. "Under Floor Cleaning" ->
// "Under Floor Cleaning - Second Pass") — the new scope needs the same
// floor plans ready to mark up fresh, not what was already logged against
// the original.
//
// Skipping tile pyramids follows the exact same reasoning PageSettingsModal's
// existing "Copy sheet to another scope" feature already settled on:
// duplicating potentially thousands of small tile files one at a time would
// be slow and fragile. A duplicated sheet just starts untiled, same as any
// freshly-imported one, re-tileable via the existing Tile button.
import { supabase } from './supabase'
import { storagePathFrom } from './storageUrls'

async function copyStorageFile(stored, newPath) {
  if (!stored) return null
  // data:/blob: values are already self-contained (old inline rows, or an
  // upload that failed and fell back to one) — nothing to duplicate.
  if (stored.startsWith('data:') || stored.startsWith('blob:')) return stored
  const { error } = await supabase.storage.from('floor-plans').copy(storagePathFrom(stored), newPath)
  if (error) { console.warn('[DuplicateScope] storage copy failed:', stored, '->', newPath, error); return null }
  return newPath
}

export async function duplicateScope(sourceScope, newName, onProgress) {
  onProgress?.('Creating scope…')
  const { data: newScope, error: scopeErr } = await supabase.from('projects').insert({
    job_id: sourceScope.job_id,
    name: newName,
    description: newName,
    status: 'active',
    cost: sourceScope.cost,
    lunch_break_minutes: sourceScope.lunch_break_minutes,
    daily_sf_target: sourceScope.daily_sf_target,
    total_sf_target: sourceScope.total_sf_target,
    daily_lf_target: sourceScope.daily_lf_target,
    total_lf_target: sourceScope.total_lf_target,
    target_uom: sourceScope.target_uom,
  }).select().single()
  if (scopeErr) throw scopeErr

  try {
    const [{ data: members }, { data: rateOverrides }, { data: pages, error: pagesErr }] = await Promise.all([
      supabase.from('project_members').select('user_id').eq('project_id', sourceScope.id),
      // Pre-migration DB tolerance — a missing table just means no overrides
      // to copy, not a failed duplicate.
      supabase.from('project_tag_rate_overrides').select('tag_id, rate_per_day, rate_per_man_hour').eq('project_id', sourceScope.id)
        .then(res => res.error ? { data: [] } : res),
      supabase.from('pages').select('*').eq('project_id', sourceScope.id).order('created_at'),
    ])
    if (pagesErr) throw pagesErr

    if (members?.length) {
      const { error } = await supabase.from('project_members').insert(members.map(m => ({ project_id: newScope.id, user_id: m.user_id })))
      if (error) console.warn('[DuplicateScope] Could not copy team members:', error)
    }
    if (rateOverrides?.length) {
      const { error } = await supabase.from('project_tag_rate_overrides').insert(
        rateOverrides.map(o => ({ project_id: newScope.id, tag_id: o.tag_id, rate_per_day: o.rate_per_day, rate_per_man_hour: o.rate_per_man_hour }))
      )
      if (error) console.warn('[DuplicateScope] Could not copy rate overrides:', error)
    }

    const total = pages?.length || 0
    for (const [i, page] of (pages || []).entries()) {
      onProgress?.(`Copying "${page.name}" (${i + 1}/${total})…`)
      const ext = (storagePathFrom(page.floor_plan_url) || '').split('.').pop() || 'bin'
      const newFloorPlanUrl = await copyStorageFile(page.floor_plan_url, `${newScope.id}/${Date.now()}_${i}.${ext}`)

      const { data: newPage, error: pageErr } = await supabase.from('pages').insert({
        project_id: newScope.id,
        name: page.name,
        floor_plan_url: newFloorPlanUrl,
        // cached_image_url (a rendered-PDF-as-PNG speed-up cache) is
        // regenerated from the source file on next view — not worth a
        // second storage copy just for that.
        scale_pixels_per_foot: page.scale_pixels_per_foot,
        ppi: page.ppi,
        pixels_per_foot: page.pixels_per_foot,
        calibrated: page.calibrated,
        scale: page.scale,
        unit_of_measure: page.unit_of_measure,
        daily_target: page.daily_target,
        total_target: page.total_target,
      }).select().single()
      if (pageErr) throw pageErr

      const { data: tagRows } = await supabase.from('page_tags').select('tag_id').eq('page_id', page.id)
      if (tagRows?.length) {
        const { error } = await supabase.from('page_tags').insert(tagRows.map(t => ({ page_id: newPage.id, tag_id: t.tag_id })))
        if (error) console.warn('[DuplicateScope] Could not copy sheet tags:', error)
      }
    }
  } catch (err) {
    // The scope itself (and whatever pages/members did make it across)
    // stay — surfacing the error rather than silently rolling back lets
    // the admin see exactly what's there and finish or retry by hand,
    // rather than losing a partially-successful copy of a large scope.
    err.partialScope = newScope
    throw err
  }

  return newScope
}
