import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import Layout from '../components/Layout'
import { useAuth } from '../contexts/AuthContext'
import { supabase } from '../lib/supabase'
import { isNativeApp } from '../lib/platform'
import { formatPhone } from '../lib/phone'
import { INTEGRATIONS } from '../lib/integrations'

const TIMEZONE_OPTIONS = [
  { value: 'America/New_York', label: 'Eastern (ET)' },
  { value: 'America/Chicago', label: 'Central (CT)' },
  { value: 'America/Denver', label: 'Mountain (MT)' },
  { value: 'America/Phoenix', label: 'Mountain — no DST (AZ)' },
  { value: 'America/Los_Angeles', label: 'Pacific (PT)' },
  { value: 'America/Anchorage', label: 'Alaska (AKT)' },
  { value: 'Pacific/Honolulu', label: 'Hawaii (HST)' },
]

const CURRENCY_OPTIONS = ['USD', 'CAD', 'MXN']

const ROLE_LABELS = { admin: 'Admin', pm: 'PM', superintendent: 'Superintendent', foreman: 'Foreman' }

// Display-only seat allowance, independent of the real Stripe plan now
// backing organizations.plan/plan_status (see
// supabase-migration-stripe-billing.sql) — none of the plans actually
// enforce a member limit yet, so this stays a flat number rather than
// varying per plan (adding a member past it still works today).
const PLAN_MEMBER_LIMIT = 25

const PLAN_LABELS = { free: 'Free', starter: 'Starter', pro: 'Pro', business: 'Business', enterprise: 'Enterprise' }
const PLAN_STATUS_LABELS = { active: 'Active', cancelled: 'Cancelled', past_due: 'Past Due', trialing: 'Trialing' }

function ToggleGroup({ options, value, onChange }) {
  return (
    <div className="flex gap-2 flex-wrap">
      {options.map(opt => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${
            value === opt.value
              ? 'bg-accent/10 text-accent border-accent/30'
              : 'bg-surface-2 text-muted hover:text-gray-700 dark:hover:text-gray-300 border-border'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

// org-logos is a public bucket (see supabase-migration-org-logo.sql) — a
// logo is meant to be printed on reports handed to clients/GCs, so there's
// nothing to gate behind a signed URL the way floor plans/photos are.
function orgLogoPublicUrl(path) {
  if (!path) return null
  return supabase.storage.from('org-logos').getPublicUrl(path).data?.publicUrl || null
}

function CompanyProfileCard({ org, onSaved }) {
  const [name, setName] = useState(org.name || '')
  const [address, setAddress] = useState(org.address || '')
  const [phone, setPhone] = useState(org.phone || '')
  const [website, setWebsite] = useState(org.website || '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [logoBusy, setLogoBusy] = useState(false)
  const [logoError, setLogoError] = useState('')

  async function handleLogoChange(e) {
    const file = e.target.files?.[0]
    e.target.value = '' // lets the same file be re-picked later if needed
    if (!file) return
    setLogoBusy(true)
    setLogoError('')
    try {
      const ext = (file.name.split('.').pop() || 'png').toLowerCase()
      const path = `${org.id}/logo.${ext}`
      // A previous logo at a different extension (e.g. replacing a .png
      // with a .jpg) would otherwise be left behind as an orphaned file —
      // upsert only overwrites an exact path match.
      if (org.logo_url && org.logo_url !== path) {
        await supabase.storage.from('org-logos').remove([org.logo_url])
      }
      const { error: upErr } = await supabase.storage.from('org-logos').upload(path, file, { upsert: true, contentType: file.type })
      if (upErr) throw upErr
      const { data, error: sErr } = await supabase.from('organizations').update({ logo_url: path }).eq('id', org.id).select().single()
      if (sErr) throw sErr
      if (!data) throw new Error("Nothing was saved — you may not have permission to edit the company profile.")
      onSaved(data)
    } catch (err) {
      setLogoError(err.message)
    } finally {
      setLogoBusy(false)
    }
  }

  async function handleRemoveLogo() {
    if (!org.logo_url) return
    setLogoBusy(true)
    setLogoError('')
    try {
      await supabase.storage.from('org-logos').remove([org.logo_url])
      const { data, error: sErr } = await supabase.from('organizations').update({ logo_url: null }).eq('id', org.id).select().single()
      if (sErr) throw sErr
      onSaved(data)
    } catch (err) {
      setLogoError(err.message)
    } finally {
      setLogoBusy(false)
    }
  }

  async function handleSave(e) {
    e.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) return
    setSaving(true)
    setError('')
    setSaved(false)
    try {
      const trimmedWebsite = website.trim()
      const patch = {
        name: trimmedName,
        address: address.trim() || null,
        phone: phone.trim() || null,
        // A bare domain like "mycompany.com" (the most natural way to type
        // this) has no scheme, which is fine to store as typed — nothing
        // else in the app currently turns this into a clickable link, so
        // there's no reason to force a particular shape on it here.
        website: trimmedWebsite || null,
      }
      // .select().single() on purpose — a plain .update() with no .select()
      // reports success even if RLS blocks the row (a zero-row match isn't
      // an error to Postgres), which would otherwise look like it saved
      // here but silently revert on the next reload. See
      // supabase-migration-company-hub.sql for the UPDATE policy this
      // depends on.
      const { data, error: sErr } = await supabase.from('organizations').update(patch).eq('id', org.id).select().single()
      if (sErr) throw sErr
      if (!data) throw new Error("Nothing was saved — you may not have permission to edit the company profile (check the organizations table's RLS update policy).")
      onSaved(data)
      setSaved(true)
      setTimeout(() => setSaved(false), 2500)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="card">
      <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-4">Company Profile</h2>
      <form onSubmit={handleSave} className="space-y-4">
        <div>
          <label className="label">Company Logo</label>
          <p className="text-xs text-muted mb-2">Shown in the top-right corner of Sheet Reports.</p>
          <div className="flex items-center gap-4">
            <div className="w-20 h-20 rounded-lg border border-border bg-surface-2 flex items-center justify-center overflow-hidden shrink-0">
              {org.logo_url ? (
                <img src={orgLogoPublicUrl(org.logo_url)} alt="Company logo" className="w-full h-full object-contain" />
              ) : (
                <span className="text-xs text-muted">No logo</span>
              )}
            </div>
            <div className="flex flex-col items-start gap-1.5">
              <label className={`btn-secondary text-sm ${logoBusy ? 'opacity-60 pointer-events-none' : 'cursor-pointer'}`}>
                {logoBusy ? 'Working…' : org.logo_url ? 'Replace Logo' : 'Upload Logo'}
                <input
                  type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
                  onChange={handleLogoChange} disabled={logoBusy}
                />
              </label>
              {org.logo_url && (
                <button type="button" onClick={handleRemoveLogo} disabled={logoBusy} className="text-xs text-red-500 hover:text-red-600">
                  Remove Logo
                </button>
              )}
            </div>
          </div>
          {logoError && <div className="mt-2 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{logoError}</div>}
        </div>
        <div>
          <label className="label">Company Name *</label>
          <input className="input" value={name} onChange={e => setName(e.target.value)} required />
        </div>
        <div>
          <label className="label">Address</label>
          <input className="input" value={address} onChange={e => setAddress(e.target.value)} placeholder="123 Main St, Dallas, TX" />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">Phone</label>
            <input className="input" type="tel" value={phone} onChange={e => setPhone(formatPhone(e.target.value))} placeholder="(555) 555-5555" />
          </div>
          <div>
            <label className="label">Website</label>
            {/* type="text", not "url" — a bare domain like "mycompany.com"
                (the most natural way to type this, no https://) fails the
                browser's native url-input validation, which silently blocks
                the form's submit event before handleSave ever runs. There's
                nothing else here needing the url keyboard/validation badly
                enough to trade away typing it the plain way.
                autoCapitalize="off" — plain text inputs auto-capitalize
                their first letter on mobile (iOS/Android), which type="url"
                inputs are normally exempt from; a domain typed that way on
                a phone/iPad would otherwise start "Mycompany.com" instead
                of "mycompany.com". */}
            <input
              className="input" type="text" autoCapitalize="off" autoCorrect="off" spellCheck="false"
              value={website} onChange={e => setWebsite(e.target.value)} placeholder="mycompany.com"
            />
          </div>
        </div>

        {error && <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{error}</div>}
        {saved && <div className="bg-accent/10 border border-accent/30 rounded-lg px-3 py-2 text-accent text-sm">Saved.</div>}

        <div className="flex justify-end">
          <button type="submit" disabled={saving || !name.trim()} className="btn-primary">
            {saving ? 'Saving...' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  )
}

function SettingsCard({ org, onSaved }) {
  const [unitSystem, setUnitSystem] = useState(org.unit_system || 'imperial')
  const [measurementDisplay, setMeasurementDisplay] = useState(org.measurement_display || 'decimal')
  const [dateFormat, setDateFormat] = useState(org.date_format || 'MM/DD/YYYY')
  const [timezone, setTimezone] = useState(org.timezone || 'America/Chicago')
  const [dailyTarget, setDailyTarget] = useState(org.default_daily_target ?? 0)
  const [currency, setCurrency] = useState(org.currency || 'USD')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  async function handleSave(e) {
    e.preventDefault()
    setSaving(true)
    setError('')
    setSaved(false)
    try {
      const patch = {
        unit_system: unitSystem,
        measurement_display: measurementDisplay,
        date_format: dateFormat,
        timezone,
        currency,
        default_daily_target: parseFloat(dailyTarget) || 0,
      }
      const { data, error: sErr } = await supabase.from('organizations').update(patch).eq('id', org.id).select().single()
      if (sErr) throw sErr
      if (!data) throw new Error("Nothing was saved — you may not have permission to edit company settings (check the organizations table's RLS update policy).")
      onSaved(data)
      setSaved(true)
      setTimeout(() => setSaved(false), 2500)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="card">
      <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-4">Settings & Preferences</h2>
      <form onSubmit={handleSave} className="space-y-4">
        <div>
          <label className="label">Units</label>
          <ToggleGroup
            value={unitSystem}
            onChange={setUnitSystem}
            options={[
              { value: 'imperial', label: 'Imperial (SF, LF, in)' },
              { value: 'metric', label: 'Metric (m², cm, m)' },
            ]}
          />
        </div>
        <div>
          <label className="label">Measurement Display</label>
          <ToggleGroup
            value={measurementDisplay}
            onChange={setMeasurementDisplay}
            options={[
              { value: 'fraction', label: 'Fraction (1/8")' },
              { value: 'decimal', label: 'Decimal (0.125")' },
            ]}
          />
        </div>
        <div>
          <label className="label">Date Format</label>
          <ToggleGroup
            value={dateFormat}
            onChange={setDateFormat}
            options={[
              { value: 'MM/DD/YYYY', label: 'MM/DD/YYYY' },
              { value: 'DD/MM/YYYY', label: 'DD/MM/YYYY' },
            ]}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">Time Zone</label>
            <select className="input" value={timezone} onChange={e => setTimezone(e.target.value)}>
              {TIMEZONE_OPTIONS.map(tz => <option key={tz.value} value={tz.value}>{tz.label}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Currency</label>
            <select className="input" value={currency} onChange={e => setCurrency(e.target.value)}>
              {CURRENCY_OPTIONS.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>
        <div>
          <label className="label">Default Daily SF Target</label>
          <input className="input" type="number" min="0" value={dailyTarget} onChange={e => setDailyTarget(e.target.value)} placeholder="e.g. 5000" />
        </div>

        {error && <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{error}</div>}
        {saved && <div className="bg-accent/10 border border-accent/30 rounded-lg px-3 py-2 text-accent text-sm">Saved.</div>}

        <div className="flex justify-end">
          <button type="submit" disabled={saving} className="btn-primary">
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      </form>
    </div>
  )
}

// Company-wide line items ("Wood Floor", "Carpet Tile", "Rubber Base"),
// each with its own unit and an optional rate per man-hour and/or per day
// (supabase-migration-tags-production-rates.sql). Scope Settings tags a
// scope with one of these; the scope then reads the rate LIVE from here
// (never copies it), so editing a rate updates every scope using that tag
// immediately. Rows save individually (matching a spreadsheet-style
// add-row flow) rather than one bulk Save for the whole card, since each
// row is its own `tags` table record, not a field on `organizations`.
function ProductionRatesCard({ orgId }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  async function load() {
    setLoading(true)
    setLoadError('')
    // Excludes a tag scoped to just one project (see Scope Settings' own
    // Production Rates section and supabase-migration-project-tag-rate-
    // overrides.sql) — those are deliberately kept off this shared,
    // company-wide list.
    const { data, error } = await supabase.from('tags').select('*').is('project_id', null).order('name')
    if (error) setLoadError(error.message)
    else setRows((data || []).map(t => ({ ...t, _dirty: false, _saving: false, _error: '' })))
    setLoading(false)
  }

  useEffect(() => { load() }, [])

  function addRow() {
    setRows(rs => [...rs, {
      id: `new-${Date.now()}`, _isNew: true, _dirty: false, _saving: false, _error: '',
      name: '', uom: 'sf', rate_per_day: '', rate_per_man_hour: '',
    }])
  }

  function patchRow(id, patch) {
    setRows(rs => rs.map(r => r.id === id ? { ...r, ...patch, _dirty: true, _error: '' } : r))
  }

  async function saveRow(id) {
    const row = rows.find(r => r.id === id)
    if (!row) return
    if (!row.name.trim()) { patchRow(id, { _error: 'Name is required.' }); return }
    setRows(rs => rs.map(r => r.id === id ? { ...r, _saving: true, _error: '' } : r))
    const payload = {
      organization_id: orgId,
      name: row.name.trim(),
      uom: row.uom,
      rate_per_day: row.rate_per_day === '' || row.rate_per_day == null ? null : parseFloat(row.rate_per_day),
      rate_per_man_hour: row.rate_per_man_hour === '' || row.rate_per_man_hour == null ? null : parseFloat(row.rate_per_man_hour),
    }
    try {
      const query = row._isNew
        ? supabase.from('tags').insert(payload).select().single()
        : supabase.from('tags').update(payload).eq('id', row.id).select().single()
      const { data, error } = await query
      if (error) throw error
      setRows(rs => rs.map(r => r.id === id ? { ...data, _isNew: false, _dirty: false, _saving: false, _error: '' } : r))
    } catch (err) {
      // 23505 = unique_violation, thrown by tags' UNIQUE(organization_id, name)
      const message = err.code === '23505' ? 'A tag with this name already exists.' : (err.message || 'Failed to save.')
      setRows(rs => rs.map(r => r.id === id ? { ...r, _saving: false, _error: message } : r))
    }
  }

  async function deleteRow(id) {
    const row = rows.find(r => r.id === id)
    if (!row) return
    if (row._isNew) { setRows(rs => rs.filter(r => r.id !== id)); return }
    if (!confirm(`Delete the "${row.name}" tag? Sheets tagged with it will lose this tag and its rate.`)) return
    setRows(rs => rs.map(r => r.id === id ? { ...r, _saving: true } : r))
    try {
      const { error } = await supabase.from('tags').delete().eq('id', id)
      if (error) throw error
      setRows(rs => rs.filter(r => r.id !== id))
    } catch (err) {
      setRows(rs => rs.map(r => r.id === id ? { ...r, _saving: false, _error: err.message || 'Failed to delete.' } : r))
    }
  }

  return (
    <div className="card">
      <div className="mb-1">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Production Rates</h2>
        <p className="text-xs text-muted mt-0.5">
          Tag sheets in Sheet Settings with these line items to track actual production against your company's standard rate.
        </p>
      </div>

      {loading ? (
        <p className="text-sm text-muted mt-3">Loading...</p>
      ) : loadError ? (
        <div className="mt-3 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">
          {loadError}
          {/* Most likely cause: supabase-migration-tags-production-rates.sql hasn't been run yet. */}
        </div>
      ) : (
        <div className="mt-4 space-y-2">
          {rows.length > 0 && (
            <div className="hidden sm:flex items-center gap-2 px-1 text-xs text-muted">
              <span className="flex-1 min-w-0">Tag Name</span>
              <span className="w-20 shrink-0">Unit</span>
              <span className="w-28 shrink-0">Per Man-Hour</span>
              <span className="w-28 shrink-0">Per Day</span>
              <span className="w-16 shrink-0" />
            </div>
          )}
          {rows.map(row => (
            <div key={row.id} className="rounded-lg border border-border p-2">
              <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                <input
                  className="input flex-1 min-w-[140px]" placeholder="e.g. Carpet Tile"
                  value={row.name} onChange={e => patchRow(row.id, { name: e.target.value })}
                />
                <select
                  className="input w-full sm:w-20 shrink-0"
                  value={row.uom} onChange={e => patchRow(row.id, { uom: e.target.value })}
                >
                  <option value="sf">SF</option>
                  <option value="lf">LF</option>
                  <option value="each">EA</option>
                </select>
                <input
                  className="input w-full sm:w-28 shrink-0" type="number" min="0" placeholder="Per man-hr"
                  value={row.rate_per_man_hour ?? ''} onChange={e => patchRow(row.id, { rate_per_man_hour: e.target.value })}
                />
                <input
                  className="input w-full sm:w-28 shrink-0" type="number" min="0" placeholder="Per day"
                  value={row.rate_per_day ?? ''} onChange={e => patchRow(row.id, { rate_per_day: e.target.value })}
                />
                <div className="flex gap-1 shrink-0 w-16 justify-end">
                  <button
                    type="button" onClick={() => saveRow(row.id)} disabled={row._saving || !row._dirty}
                    title="Save" className="btn-ghost p-1.5 disabled:opacity-30"
                  >
                    <svg className="w-4 h-4 text-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" /></svg>
                  </button>
                  <button
                    type="button" onClick={() => deleteRow(row.id)} disabled={row._saving}
                    title="Delete" className="btn-ghost p-1.5 disabled:opacity-30"
                  >
                    <svg className="w-4 h-4 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                  </button>
                </div>
              </div>
              {row._error && <p className="text-xs text-red-500 mt-1.5 px-1">{row._error}</p>}
            </div>
          ))}
          {rows.length === 0 && <p className="text-sm text-muted">No production rates yet — add your first line item below.</p>}
        </div>
      )}

      <button type="button" onClick={addRow} className="btn-secondary text-sm mt-3">+ Add Tag</button>
    </div>
  )
}

function TeamCard({ people }) {
  const navigate = useNavigate()
  return (
    <div className="card">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Team</h2>
        <span className="text-xs text-muted">{people.length} {people.length === 1 ? 'member' : 'members'}</span>
      </div>
      {people.length === 0 ? (
        <p className="text-sm text-muted mb-4">No one yet.</p>
      ) : (
        <div className="divide-y divide-border mb-4">
          {people.map(p => (
            <div key={p.id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold text-bg shrink-0"
                style={{ backgroundColor: p.avatar_color || '#4ade80' }}
              >
                {(p.full_name || p.email || 'U')[0].toUpperCase()}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-900 dark:text-white truncate">{p.full_name || '(no name)'}</p>
              </div>
              <span className={`text-xs px-1.5 py-0.5 rounded-full shrink-0 ${p.last_login_at ? 'bg-accent/10 text-accent' : 'bg-yellow-500/10 text-yellow-600 dark:text-yellow-400'}`}>
                {p.last_login_at ? 'Active' : 'Invited'}
              </span>
              <span className="text-xs text-muted capitalize shrink-0 w-24 text-right">{ROLE_LABELS[p.role] || p.role}</span>
            </div>
          ))}
        </div>
      )}
      <button onClick={() => navigate('/team')} className="btn-secondary w-full">Manage Team</button>
    </div>
  )
}

// Connect/disconnect for every known integration. The actual tokens never
// pass through this component: connect() asks the provider's own auth.js
// for a ready-made auth URL (sending the user's own Supabase session so
// the server knows who's connecting) and just navigates there; status
// comes from the unified api/integrations/status, which only ever reports
// true/false per provider (see supabase-migration-integration-connections.sql
// for why tokens are never exposed to the browser).
function IntegrationsCard() {
  const [status, setStatus] = useState(null) // null = still checking; else { [provider]: {connected, connectedAt} }
  const [connectingProvider, setConnectingProvider] = useState(null)
  const [disconnectingProvider, setDisconnectingProvider] = useState(null)
  const [error, setError] = useState('')

  async function authedFetch(url, options) {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not signed in.')
    const res = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${session.access_token}`, ...(options?.headers || {}) },
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.message || data.error || 'Request failed.')
    return data
  }

  useEffect(() => {
    authedFetch('/api/integrations/status').then(setStatus).catch(err => {
      // Swallowing this used to hide real failures (e.g. a missing
      // SUPABASE_SERVICE_ROLE_KEY on the deployed function) behind a plain
      // "Not connected" — no way to tell that apart from a genuine
      // never-connected state. Show it instead.
      setStatus({})
      setError('Could not check integration status: ' + err.message)
    })
    // Coming back from a provider's consent screen — surface any error,
    // then drop the query params so refreshing the page doesn't replay them.
    const params = new URLSearchParams(window.location.search)
    const sawCallback = INTEGRATIONS.some(i => params.has(`${i.paramPrefix}_connected`) || params.has(`${i.paramPrefix}_error`))
    if (sawCallback) {
      for (const i of INTEGRATIONS) {
        const errParam = params.get(`${i.paramPrefix}_error`)
        if (errParam) setError(`${i.label} connection failed: ` + errParam)
      }
      window.history.replaceState({}, '', window.location.pathname)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function connect(integration) {
    setConnectingProvider(integration.provider)
    setError('')
    try {
      const { authUrl } = await authedFetch(integration.authUrl)
      window.location.href = authUrl
    } catch (err) {
      setError(err.message)
      setConnectingProvider(null)
    }
  }

  async function disconnect(integration) {
    setDisconnectingProvider(integration.provider)
    setError('')
    try {
      await authedFetch('/api/integrations/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: integration.provider }),
      })
      setStatus(s => ({ ...s, [integration.provider]: { connected: false, connectedAt: null } }))
    } catch (err) {
      setError(err.message)
    } finally {
      setDisconnectingProvider(null)
    }
  }

  return (
    <div className="card">
      <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-4">Integrations</h2>
      <div className="divide-y divide-border">
        {INTEGRATIONS.map(integration => {
          const connected = !!status?.[integration.provider]?.connected
          return (
            <div key={integration.provider} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div>
                <p className="text-sm font-medium text-gray-900 dark:text-white">{integration.label}</p>
                <p className="text-sm text-muted">
                  {status === null ? 'Checking connection…' : connected ? integration.connectedCopy : 'Not connected.'}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {connected && (
                  <button
                    type="button"
                    onClick={() => disconnect(integration)}
                    disabled={disconnectingProvider === integration.provider}
                    className="btn-ghost text-red-600 dark:text-red-400"
                  >
                    {disconnectingProvider === integration.provider ? 'Disconnecting…' : 'Disconnect'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => connect(integration)}
                  disabled={connectingProvider === integration.provider}
                  className="btn-secondary"
                >
                  {connectingProvider === integration.provider ? 'Connecting…' : connected ? 'Reconnect' : 'Connect'}
                </button>
              </div>
            </div>
          )
        })}
      </div>
      {error && <div className="mt-3 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{error}</div>}
    </div>
  )
}

// Subscribing (Pricing.jsx) and managing an existing subscription (the
// Stripe customer portal) both need the caller's own org resolved
// server-side — see api/stripe/_lib.js's getCallerProfile for why this
// can't just trust a client-supplied id.
function PlanUsageCard({ org, people, usage }) {
  const navigate = useNavigate()
  const [managing, setManaging] = useState(false)
  const [error, setError] = useState('')

  const planLabel = PLAN_LABELS[org.plan] || org.plan || 'Free'
  const statusLabel = PLAN_STATUS_LABELS[org.plan_status] || org.plan_status || 'Active'
  const statusClass = org.plan_status === 'active' || !org.plan_status
    ? 'bg-accent/10 text-accent'
    : org.plan_status === 'trialing'
      ? 'bg-blue-500/10 text-blue-500'
      : 'bg-red-500/10 text-red-500'

  async function manageBilling() {
    setManaging(true)
    setError('')
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) throw new Error('Not signed in.')
      const res = await fetch('/api/stripe/portal', {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access_token}` },
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message || data.error || 'Could not open the billing portal.')
      window.location.href = data.url
    } catch (err) {
      setError(err.message)
      setManaging(false)
    }
  }

  return (
    <div className="card">
      <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-4">Plan & Billing</h2>
      <div className="space-y-3 mb-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted shrink-0">Current Plan</span>
          <span className="text-sm font-medium text-gray-900 dark:text-white text-right">{planLabel}</span>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted shrink-0">Status</span>
          <span className={`text-xs px-1.5 py-0.5 rounded-full ${statusClass}`}>{statusLabel}</span>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted shrink-0">Storage Used</span>
          <span className="text-sm font-medium text-gray-900 dark:text-white text-right">
            {usage.pages} {usage.pages === 1 ? 'floor plan' : 'floor plans'} · {usage.sessions} {usage.sessions === 1 ? 'session' : 'sessions'}
          </span>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted shrink-0">Team Members</span>
          <span className={`text-sm font-medium ${people.length > PLAN_MEMBER_LIMIT ? 'text-red-500' : 'text-gray-900 dark:text-white'}`}>
            {people.length} / {PLAN_MEMBER_LIMIT}
          </span>
        </div>
      </div>
      {error && <div className="mb-3 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-red-600 dark:text-red-400 text-sm">{error}</div>}
      {isNativeApp() ? (
        // No Stripe Checkout/portal inside the native app — see
        // src/lib/platform.js. Plan changes and billing only ever happen
        // on the web.
        <p className="text-xs text-muted">Manage your plan and billing at live-trak.ai.</p>
      ) : (
        <div className="flex gap-2">
          <button onClick={() => navigate('/pricing')} className="btn-secondary flex-1">Upgrade Plan</button>
          {org.stripe_customer_id && (
            <button onClick={manageBilling} disabled={managing} className="btn-primary flex-1">
              {managing ? 'Opening...' : 'Manage Billing'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export default function CompanyHub() {
  const { profile } = useAuth()
  const navigate = useNavigate()

  const [org, setOrg] = useState(null)
  const [people, setPeople] = useState([])
  const [usage, setUsage] = useState({ sessions: 0, pages: 0 })
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  const isAdmin = profile?.role === 'admin'

  useEffect(() => {
    if (profile && !isAdmin) navigate('/projects', { replace: true })
  }, [profile, isAdmin, navigate])

  async function loadAll() {
    if (!profile?.organization_id) {
      setLoading(false)
      setLoadError('Your account isn\'t linked to a company yet — try refreshing the page.')
      return
    }
    setLoading(true)
    setLoadError('')
    try {
      const [{ data: orgData, error: orgErr }, { data: peopleData }, { count: sessionCount }, { count: pageCount }] = await Promise.all([
        supabase.from('organizations').select('*').eq('id', profile.organization_id).single(),
        supabase.from('profiles').select('*').order('full_name'),
        supabase.from('sessions').select('id', { count: 'exact', head: true }),
        supabase.from('pages').select('id', { count: 'exact', head: true }),
      ])
      if (orgErr) throw orgErr
      setOrg(orgData)
      // Excludes anyone removed from the team (see Team.jsx) — filtered
      // client-side so this still works before
      // supabase-migration-team-active.sql has been run. The full roster,
      // removed people included, still lives on the Team page this links
      // to ("Manage Team" below).
      setPeople((peopleData || []).filter(p => p.active !== false))
      setUsage({ sessions: sessionCount ?? 0, pages: pageCount ?? 0 })
    } catch (err) {
      console.error('[CompanyHub] load error:', err)
      setLoadError(err.message || 'Failed to load the company hub.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { if (isAdmin) loadAll() }, [isAdmin])

  if (!isAdmin) return null

  return (
    <Layout>
      <div className="max-w-3xl mx-auto px-4 py-8">
        <h1 className="text-xl font-bold text-gray-900 dark:text-white mb-6">Company Hub</h1>

        {loading ? (
          <p className="text-sm text-muted">Loading...</p>
        ) : loadError ? (
          <div className="text-center py-16">
            <p className="text-gray-700 dark:text-gray-300 font-medium mb-1">Failed to load</p>
            <p className="text-sm text-muted mb-4">{loadError}</p>
            <button onClick={loadAll} className="btn-secondary">Try again</button>
          </div>
        ) : (
          <div className="space-y-6">
            <CompanyProfileCard org={org} onSaved={updated => setOrg(o => ({ ...o, ...updated }))} />
            <SettingsCard org={org} onSaved={updated => setOrg(o => ({ ...o, ...updated }))} />
            <ProductionRatesCard orgId={org.id} />
            <TeamCard people={people} />
            <IntegrationsCard />
            <PlanUsageCard org={org} people={people} usage={usage} />
          </div>
        )}
      </div>
    </Layout>
  )
}
