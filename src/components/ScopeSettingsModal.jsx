import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

const STATUS_OPTIONS = ['active', 'completed', 'on hold']

// Shared by both ProjectDetail.jsx (the gear icon on a scope's card in the
// Scopes list) and ScopeDetail.jsx (the gear icon once you're inside a
// scope) — these used to be two separate copies of this modal that had
// quietly drifted apart (one had the Tags/production-rate picker and unit
// selector, the other didn't; one gated Contract Cost by role, the other
// always allowed it). One shared modal means a feature added here shows up
// in both places automatically instead of drifting apart again.
//
// Unit of Measure, Tags, and Daily/Total Target all moved OUT of this modal
// and onto the individual sheet (ScopeDetail.jsx's Sheet Settings, opened
// from a page thumbnail's own gear icon) — see
// supabase-migration-page-uom.sql/supabase-migration-page-tags.sql. A scope
// can now hold sheets doing different kinds of work in different units
// (e.g. an LF floor-cleaning sheet and an Each "Generators" sheet in the
// same scope), so a single scope-wide unit/tag/target could never
// correctly represent that; each sheet owns its own.
//
// Deliberately never touches `description` — ScopeDetail.jsx's own "Edit
// Info" is the one place that field is actually meant to be a distinct
// subtitle from the name (shown below it when set); this modal only ever
// edits `name`, matching how ScopeDetail.jsx's settings always worked.
export default function ScopeSettingsModal({ scope, canEditCost = true, canManageRates = false, organizationId, onClose, onSaved, onDelete, onDuplicate }) {
  const [name, setName] = useState(scope.name || '')
  const [status, setStatus] = useState(scope.status || 'active')
  const [cost, setCost] = useState(scope.cost ?? '')
  const [lunchBreak, setLunchBreak] = useState(scope.lunch_break_minutes ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  // Separate from saving/error above — Delete and Save Changes are two
  // independent actions on this form, and running one shouldn't disable or
  // show stale error state from the other.
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')

  // ── Duplicate ────────────────────────────────────────────────────────
  const [duplicateOpen, setDuplicateOpen] = useState(false)
  const [duplicateName, setDuplicateName] = useState(`${scope.name} (Copy)`)
  const [duplicating, setDuplicating] = useState(false)
  const [duplicateProgress, setDuplicateProgress] = useState('')
  const [duplicateError, setDuplicateError] = useState('')

  async function handleDuplicate() {
    const trimmed = duplicateName.trim()
    if (!trimmed) return
    setDuplicating(true)
    setDuplicateError('')
    try {
      await onDuplicate(scope, trimmed, setDuplicateProgress)
      onClose()
    } catch (err) {
      setDuplicateError(err.message || 'Failed to duplicate scope.')
      setDuplicating(false)
      setDuplicateProgress('')
    }
  }

  // ── Production Rates ──────────────────────────────────────────────────
  // See supabase-migration-project-tag-rate-overrides.sql. Two kinds of
  // row share this list: a company-wide tag (Company Hub), editing which
  // writes a project_tag_rate_overrides row rather than touching the
  // shared tag itself — every other scope keeps using the company
  // default; and a tag scoped to just this project (tags.project_id),
  // which has no separate override concept since nothing else uses it —
  // editing it writes the tag row directly, same as Company Hub does for
  // a company-wide one.
  const [rateRows, setRateRows] = useState([])
  const [ratesLoading, setRatesLoading] = useState(true)
  const [ratesLoadError, setRatesLoadError] = useState('')

  function loadRates() {
    if (!canManageRates || !organizationId) return
    setRatesLoading(true)
    setRatesLoadError('')
    Promise.all([
      supabase.from('tags').select('*').or(`project_id.is.null,project_id.eq.${scope.id}`).order('name'),
      supabase.from('project_tag_rate_overrides').select('*').eq('project_id', scope.id),
    ]).then(([tagsRes, overridesRes]) => {
      if (tagsRes.error) throw tagsRes.error
      const overrideByTag = Object.fromEntries((overridesRes.data || []).map(o => [o.tag_id, o]))
      setRateRows((tagsRes.data || []).map(t => {
        const isPrivate = t.project_id === scope.id
        const override = overrideByTag[t.id]
        return {
          id: t.id, name: t.name, uom: t.uom, isPrivate,
          rate_per_day: isPrivate ? t.rate_per_day : (override?.rate_per_day ?? t.rate_per_day),
          rate_per_man_hour: isPrivate ? t.rate_per_man_hour : (override?.rate_per_man_hour ?? t.rate_per_man_hour),
          companyRatePerDay: t.rate_per_day, companyRatePerManHour: t.rate_per_man_hour,
          hasOverride: !isPrivate && !!override,
          _dirty: false, _saving: false, _error: '',
        }
      }))
    }).catch(err => {
      setRatesLoadError(err.message || 'Could not load production rates — run supabase-migration-project-tag-rate-overrides.sql if you haven\'t yet.')
    }).finally(() => setRatesLoading(false))
  }

  useEffect(loadRates, [canManageRates, organizationId, scope.id])

  const [newTagOpen, setNewTagOpen] = useState(false)
  const [newTagName, setNewTagName] = useState('')
  const [newTagUom, setNewTagUom] = useState('sf')
  const [newTagPrivate, setNewTagPrivate] = useState(true)
  const [newTagRatePerDay, setNewTagRatePerDay] = useState('')
  const [newTagRatePerManHour, setNewTagRatePerManHour] = useState('')
  const [newTagSaving, setNewTagSaving] = useState(false)
  const [newTagError, setNewTagError] = useState('')

  async function addNewTag() {
    const trimmed = newTagName.trim()
    if (!trimmed) return
    setNewTagSaving(true)
    setNewTagError('')
    try {
      const { error: err } = await supabase.from('tags').insert({
        organization_id: organizationId,
        project_id: newTagPrivate ? scope.id : null,
        name: trimmed,
        uom: newTagUom,
        rate_per_day: newTagRatePerDay === '' ? null : parseFloat(newTagRatePerDay),
        rate_per_man_hour: newTagRatePerManHour === '' ? null : parseFloat(newTagRatePerManHour),
      })
      if (err) throw err
      setNewTagName(''); setNewTagRatePerDay(''); setNewTagRatePerManHour(''); setNewTagPrivate(true); setNewTagOpen(false)
      loadRates()
    } catch (err) {
      setNewTagError(err.code === '23505' ? 'A tag with this name already exists here.' : (err.message || 'Failed to add.'))
    } finally {
      setNewTagSaving(false)
    }
  }

  function patchRateRow(id, patch) {
    setRateRows(rs => rs.map(r => r.id === id ? { ...r, ...patch, _dirty: true, _error: '' } : r))
  }

  async function saveRateRow(id) {
    const row = rateRows.find(r => r.id === id)
    if (!row) return
    setRateRows(rs => rs.map(r => r.id === id ? { ...r, _saving: true, _error: '' } : r))
    const rate_per_day = row.rate_per_day === '' || row.rate_per_day == null ? null : parseFloat(row.rate_per_day)
    const rate_per_man_hour = row.rate_per_man_hour === '' || row.rate_per_man_hour == null ? null : parseFloat(row.rate_per_man_hour)
    try {
      const { error: err } = row.isPrivate
        ? await supabase.from('tags').update({ rate_per_day, rate_per_man_hour }).eq('id', row.id)
        : await supabase.from('project_tag_rate_overrides').upsert(
            { project_id: scope.id, tag_id: row.id, rate_per_day, rate_per_man_hour, updated_at: new Date().toISOString() },
            { onConflict: 'project_id,tag_id' },
          )
      if (err) throw err
      setRateRows(rs => rs.map(r => r.id === id ? { ...r, rate_per_day, rate_per_man_hour, hasOverride: r.isPrivate ? r.hasOverride : true, _dirty: false, _saving: false } : r))
    } catch (err) {
      setRateRows(rs => rs.map(r => r.id === id ? { ...r, _saving: false, _error: err.message || 'Failed to save.' } : r))
    }
  }

  async function resetRateRow(id) {
    const row = rateRows.find(r => r.id === id)
    if (!row || row.isPrivate) return
    setRateRows(rs => rs.map(r => r.id === id ? { ...r, _saving: true, _error: '' } : r))
    try {
      const { error: err } = await supabase.from('project_tag_rate_overrides').delete().eq('project_id', scope.id).eq('tag_id', id)
      if (err) throw err
      setRateRows(rs => rs.map(r => r.id === id
        ? { ...r, rate_per_day: r.companyRatePerDay, rate_per_man_hour: r.companyRatePerManHour, hasOverride: false, _dirty: false, _saving: false }
        : r))
    } catch (err) {
      setRateRows(rs => rs.map(r => r.id === id ? { ...r, _saving: false, _error: err.message || 'Failed to reset.' } : r))
    }
  }

  async function deletePrivateTag(id) {
    const row = rateRows.find(r => r.id === id)
    if (!row || !row.isPrivate) return
    if (!confirm(`Delete the "${row.name}" rate? It only exists on this scope, so nothing else is affected.`)) return
    setRateRows(rs => rs.map(r => r.id === id ? { ...r, _saving: true } : r))
    try {
      const { error: err } = await supabase.from('tags').delete().eq('id', id)
      if (err) throw err
      setRateRows(rs => rs.filter(r => r.id !== id))
    } catch (err) {
      setRateRows(rs => rs.map(r => r.id === id ? { ...r, _saving: false, _error: err.message || 'Failed to delete.' } : r))
    }
  }

  async function handleDelete() {
    if (!confirm(`Delete "${scope.name}"? This permanently deletes every sheet, floor plan, and session logged under this scope. This cannot be undone.`)) return
    setDeleting(true)
    setDeleteError('')
    try {
      await onDelete(scope)
      onClose()
    } catch (err) {
      setDeleteError(err.message)
      setDeleting(false)
    }
  }

  async function handleSubmit(e) {
    e.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) return
    setSaving(true)
    setError('')
    try {
      const patch = {
        name: trimmedName,
        status,
        lunch_break_minutes: lunchBreak === '' ? null : (parseFloat(lunchBreak) || null),
      }
      if (canEditCost) patch.cost = cost === '' ? null : (parseFloat(cost) || null)
      const { data, error: sErr } = await supabase.from('projects').update(patch).eq('id', scope.id).select().single()
      if (sErr) throw sErr
      if (!data) throw new Error('Nothing was saved — you may not have permission to edit this scope.')

      onSaved(patch)
      onClose()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-backdrop fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="modal-panel bg-surface border border-border rounded-2xl w-full max-w-md max-h-[85vh] overflow-hidden flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="p-6 overflow-y-auto min-h-0">
          <div className="flex items-center justify-between mb-5">
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">Scope Settings</h2>
            <button onClick={onClose} className="btn-ghost p-1.5">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="label">Scope Name *</label>
              <input className="input" value={name} onChange={e => setName(e.target.value)} required />
            </div>
            <div>
              <label className="label">Status</label>
              <select className="input capitalize" value={status} onChange={e => setStatus(e.target.value)}>
                {STATUS_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div>
              <label className="label">Contract Cost ($)</label>
              <input
                className="input" type="number" min="0" value={cost}
                onChange={e => setCost(e.target.value)}
                disabled={!canEditCost}
                placeholder="e.g. 500000"
              />
            </div>
            <div>
              {/* Deducted per crew member from a session's logged hours when
                  the Sheet Report computes man-hours (Total Hours column and
                  SF/Man-Hour) — the session itself still keeps the raw crew
                  size and hours exactly as entered. */}
              <label className="label">Lunch Break (minutes)</label>
              <input className="input" type="number" min="0" value={lunchBreak} onChange={e => setLunchBreak(e.target.value)} placeholder="e.g. 30" />
            </div>

            {error && (
              <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{error}</div>
            )}

            <div className="flex gap-2 pt-1">
              <button type="button" onClick={onClose} className="btn-secondary flex-1">Cancel</button>
              <button type="submit" disabled={saving || !name.trim()} className="btn-primary flex-1">
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>

          {canManageRates && (
            <div className="mt-5 pt-5 border-t border-border">
              <div className="flex items-center justify-between mb-1">
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Production Rates</h3>
                <button type="button" onClick={() => setNewTagOpen(o => !o)} className="btn-ghost py-0.5 px-2 text-xs">
                  {newTagOpen ? 'Cancel' : '+ Add'}
                </button>
              </div>
              <p className="text-xs text-muted mb-3">
                Override a company-wide rate just for this scope, or add a rate that only applies here.
              </p>

              {newTagOpen && (
                <div className="rounded-lg border border-border p-2 mb-3 space-y-2">
                  <input className="input" placeholder="e.g. Carpet Tile" value={newTagName} onChange={e => setNewTagName(e.target.value)} />
                  <div className="flex gap-2">
                    <select className="input w-20 shrink-0" value={newTagUom} onChange={e => setNewTagUom(e.target.value)}>
                      <option value="sf">SF</option>
                      <option value="lf">LF</option>
                      <option value="each">EA</option>
                    </select>
                    <input className="input flex-1" type="number" min="0" placeholder="Per man-hr" value={newTagRatePerManHour} onChange={e => setNewTagRatePerManHour(e.target.value)} />
                    <input className="input flex-1" type="number" min="0" placeholder="Per day" value={newTagRatePerDay} onChange={e => setNewTagRatePerDay(e.target.value)} />
                  </div>
                  <label className="flex items-center gap-2 text-xs text-muted">
                    <input type="checkbox" checked={newTagPrivate} onChange={e => setNewTagPrivate(e.target.checked)} />
                    Only use this rate on this scope (don't add it to Company Hub)
                  </label>
                  {newTagError && <p className="text-xs text-red-500">{newTagError}</p>}
                  <button type="button" onClick={addNewTag} disabled={newTagSaving || !newTagName.trim()} className="btn-primary w-full py-1.5 text-sm">
                    {newTagSaving ? 'Adding...' : 'Add'}
                  </button>
                </div>
              )}

              {ratesLoading ? (
                <p className="text-sm text-muted">Loading...</p>
              ) : ratesLoadError ? (
                <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{ratesLoadError}</div>
              ) : (
                <div className="space-y-2">
                  {rateRows.map(row => (
                    <div key={row.id} className="rounded-lg border border-border p-2">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-sm font-medium text-gray-800 dark:text-gray-200 truncate">{row.name}</span>
                        <span className="flex items-center gap-1.5 shrink-0">
                          <span className="text-xs text-muted uppercase">{row.uom}</span>
                          {row.isPrivate ? (
                            <span className="text-xs text-accent">Only here</span>
                          ) : row.hasOverride ? (
                            <button type="button" onClick={() => resetRateRow(row.id)} disabled={row._saving} className="text-xs text-muted underline hover:text-gray-700 dark:hover:text-gray-300">
                              Reset to company rate
                            </button>
                          ) : null}
                          {row.isPrivate && (
                            <button type="button" onClick={() => deletePrivateTag(row.id)} disabled={row._saving} className="btn-ghost p-1 text-red-500">
                              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                            </button>
                          )}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          className="input flex-1" type="number" min="0" placeholder="Per man-hr"
                          value={row.rate_per_man_hour ?? ''} onChange={e => patchRateRow(row.id, { rate_per_man_hour: e.target.value })}
                        />
                        <input
                          className="input flex-1" type="number" min="0" placeholder="Per day"
                          value={row.rate_per_day ?? ''} onChange={e => patchRateRow(row.id, { rate_per_day: e.target.value })}
                        />
                        <button
                          type="button" onClick={() => saveRateRow(row.id)} disabled={row._saving || !row._dirty}
                          title="Save" className="btn-ghost p-1.5 disabled:opacity-30 shrink-0"
                        >
                          <svg className="w-4 h-4 text-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" /></svg>
                        </button>
                      </div>
                      {!row.isPrivate && (
                        <p className="text-xs text-muted mt-1">
                          Company rate: {row.companyRatePerManHour != null ? `${row.companyRatePerManHour}/man-hr` : '—'}
                          {row.companyRatePerDay != null ? ` · ${row.companyRatePerDay}/day` : ''}
                        </p>
                      )}
                      {row._error && <p className="text-xs text-red-500 mt-1">{row._error}</p>}
                    </div>
                  ))}
                  {rateRows.length === 0 && <p className="text-sm text-muted">No tags yet — add one above or in Company Hub.</p>}
                </div>
              )}
            </div>
          )}

          {onDuplicate && (
            <div className="mt-5 pt-5 border-t border-border">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white mb-1">Duplicate Scope</h3>
              <p className="text-xs text-muted mb-3">
                Copies this scope's sheets (floor plans, calibration, tags), team, and production rates to a new scope — never the markup/sessions already logged. Good for a second pass on the same drawings.
              </p>
              {!duplicateOpen ? (
                <button type="button" onClick={() => setDuplicateOpen(true)} className="btn-secondary w-full text-sm">
                  Duplicate Scope
                </button>
              ) : (
                <div className="space-y-2">
                  <input
                    className="input" value={duplicateName} onChange={e => setDuplicateName(e.target.value)}
                    placeholder="New scope name" disabled={duplicating}
                  />
                  {duplicating && <p className="text-xs text-muted">{duplicateProgress || 'Working…'}</p>}
                  {duplicateError && (
                    <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{duplicateError}</div>
                  )}
                  <div className="flex gap-2">
                    <button type="button" onClick={() => setDuplicateOpen(false)} disabled={duplicating} className="btn-secondary flex-1 text-sm">Cancel</button>
                    <button type="button" onClick={handleDuplicate} disabled={duplicating || !duplicateName.trim()} className="btn-primary flex-1 text-sm">
                      {duplicating ? 'Duplicating...' : 'Duplicate'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {onDelete && (
            <div className="mt-5 pt-5 border-t border-border">
              {deleteError && (
                <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm mb-3">{deleteError}</div>
              )}
              <button type="button" onClick={handleDelete} disabled={deleting} className="btn-ghost w-full text-sm text-red-500 hover:text-red-600">
                {deleting ? 'Deleting...' : 'Delete Scope'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
