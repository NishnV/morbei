import React, { useEffect, useState } from 'react';
import AdminReturns from './AdminReturns';
import AdminOrders from './AdminOrders';
import AdminFeedback from './AdminFeedback';
import AdminNewsletter from './AdminNewsletter';
import AdminDiscounts from './AdminDiscounts';
import AdminProducts from './AdminProducts';
import AdminPasswords from './AdminPasswords';
import AdminEmails from './AdminEmails';
import { adminAPI } from '../lib/api';
import './Dashboard.css';

/**
 * The shop's dashboard: how it is doing, and the tools to run it.
 *
 * Deliberately unlinked from the site — reachable only by typing /dashboard —
 * and gated on a token the server checks. It shows business numbers, so the
 * absence of a link is convenience, not the security; the server refuses
 * without the token and refuses outright if no token is configured.
 *
 * Why this exists next to Meta's Events Manager: these numbers arrive at our
 * own domain, so they are not thinned out by tracking prevention and ad
 * blockers the way the Meta copy is, and sales are read from the orders
 * table rather than from a beacon. Where the two disagree, this one is closer.
 */

const TOKEN_KEY = 'morbei_dashboard_token';

// What is looked at every day, then what is only opened to do one job.
const VIEWS = ['overview', 'orders', 'returns', 'products', 'feedback', 'newsletter', 'discounts'];
const TOOLS = ['emails', 'passwords'];
const RANGES = [[1, '24 HOURS'], [7, '7 DAYS'], [30, '30 DAYS'], [90, '90 DAYS']];

const pct = (n) => `${(n || 0).toFixed(1)}%`;
const titleise = (handle) => String(handle || '').replace(/-/g, ' ');
const rs = (n) => `RS. ${Number(n || 0).toLocaleString('en-IN')}`;
const num = (n) => Number(n || 0).toLocaleString('en-IN');
const many = (n, one) => `${num(n)} ${one}${n === 1 ? '' : 'S'}`;
// The day as the server names it, 2026-12-25, is already India's.
const dayLabel = (day) => new Date(`${String(day).slice(0, 10)}T00:00:00Z`)
    .toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }).toUpperCase();

/** Visits a day, with the days that brought an order marked. */
const Days = ({ days }) => {
    const [at, setAt] = useState(null);
    const top = Math.max(...days.map((d) => d.sessions), 1);
    const shown = at == null ? null : days[at];
    return (
        <>
            <h2 className="dash-subtitle">VISITS BY DAY</h2>
            <p className="dash-chart-read" aria-live="polite">
                {shown
                    ? `${dayLabel(shown.day)}: ${many(shown.sessions, 'VISIT')}${shown.orders ? `, ${many(shown.orders, 'ORDER')}, ${rs(shown.salesRupees)}` : ''}`
                    : <><span className="dash-dot" /> A DAY WITH AN ORDER. BUSIEST DAY: {many(top, 'VISIT')}.</>}
            </p>
            <div className="dash-chart" role="img" aria-label={`Visits by day, ${dayLabel(days[0].day)} to ${dayLabel(days[days.length - 1].day)}. The table below has every figure.`}
                onMouseLeave={() => setAt(null)}>
                {days.map((d, i) => (
                    <div key={d.day} className={`dash-col${at === i ? ' is-active' : ''}`}
                        onMouseEnter={() => setAt(i)} onClick={() => setAt(i)}>
                        {d.orders > 0 && <span className="dash-dot" />}
                        <span className="dash-col-bar" style={{ height: `${(d.sessions / top) * 85}%` }} />
                    </div>
                ))}
            </div>
            <div className="dash-chart-ends"><span>{dayLabel(days[0].day)}</span><span>{dayLabel(days[days.length - 1].day)}</span></div>
            <details className="dash-details">
                <summary>EVERY DAY AS A TABLE</summary>
                <div className="prod-scroll">
                    <table className="dash-table">
                        <thead>
                            <tr><th>DAY</th><th>VISITS</th><th>PRODUCT VIEWS</th><th>ADDED TO BAG</th><th>CHECKOUTS</th><th>ORDERS</th><th>SALES</th></tr>
                        </thead>
                        <tbody>
                            {[...days].reverse().map((d) => (
                                <tr key={d.day}>
                                    <td className="dash-step">{dayLabel(d.day)}</td>
                                    <td className="dash-count">{num(d.sessions)}</td>
                                    <td className="dash-count">{num(d.view_content)}</td>
                                    <td className="dash-count">{num(d.add_to_cart)}</td>
                                    <td className="dash-count">{num(d.initiate_checkout)}</td>
                                    <td className="dash-count">{num(d.orders)}</td>
                                    <td className="dash-count">{d.salesRupees ? rs(d.salesRupees) : '—'}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </details>
        </>
    );
};

const Overview = ({ data }) => {
    const headline = [
        ['SALES', rs(data.revenueRupees), data.refundedRupees ? `AFTER ${rs(data.refundedRupees)} OF REFUNDS` : null],
        ['ORDERS', num(data.purchases), data.cancelled ? `${data.cancelled} MORE CANCELLED` : null],
        ['AVERAGE ORDER', data.purchases ? rs(data.averageRupees) : '—', null],
        ['VISITORS', num(data.visitors), `${many(data.sessions, 'VISIT')}`],
        ['VISITS THAT BOUGHT', pct(data.purchaseConversionRate), null],
    ];
    // Each step as a share of the one above it. A single conversion rate
    // hides which step is losing people.
    const steps = [
        ['Visits', data.sessions],
        ['Viewed a product', data.viewContentSessions, data.stepConversion.sessionToProduct, 'of visits'],
        ['Added to bag', data.addToCartSessions, data.stepConversion.productToCart, 'of those who viewed'],
        ['Started checkout', data.initiateCheckoutSessions, data.stepConversion.cartToCheckout, 'of those who added'],
        ['Ordered', data.purchases, data.stepConversion.checkoutToPurchase, 'of those who started'],
    ];
    const unreported = (data.placed ?? 0) - data.purchaseEvents;
    const mostViews = Math.max(...(data.products || []).map((p) => p.views), 1);

    return (
        <>
            <dl className="dash-headline">
                {headline.map(([label, value, note]) => (
                    <div key={label} className="dash-stat">
                        <dt className="dash-stat-label">{label}</dt>
                        <dd className="dash-stat-value">{value}</dd>
                        {note && <dd className="dash-stat-note">{note}</dd>}
                    </div>
                ))}
            </dl>

            {data.daily?.length > 1 && data.days > 1 && <Days days={data.daily} />}

            <h2 className="dash-subtitle">FROM VISIT TO ORDER</h2>
            <table className="dash-table">
                <tbody>
                    {steps.map(([label, value, rate, of]) => (
                        <tr key={label}>
                            <td className="dash-step">{label}</td>
                            <td className="dash-count">{num(value)}</td>
                            <td className="dash-rate">
                                {of && <><span className="dash-rate-value">{pct(rate)}</span><span className="dash-rate-note"> {of}</span></>}
                            </td>
                            <td className="dash-bar-cell">
                                <span className="dash-bar" style={{ width: `${data.sessions ? Math.min(100, (value / data.sessions) * 100) : 0}%` }} />
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>

            {data.products?.length > 0 && (
                <>
                    <h2 className="dash-subtitle">BY PRODUCT</h2>
                    <table className="dash-table">
                        <thead>
                            <tr><th>PRODUCT</th><th>VIEWS</th><th>ADDED TO BAG</th><th>SOLD</th><th className="dash-bar-cell" aria-label="Views, as a bar" /></tr>
                        </thead>
                        <tbody>
                            {data.products.map((p) => (
                                <tr key={p.handle}>
                                    <td className="dash-step dash-step--long">{p.title || titleise(p.handle)}</td>
                                    <td className="dash-count">{num(p.views)}</td>
                                    <td className="dash-count">{num(p.adds)}</td>
                                    <td className="dash-count">{num(p.sold)}</td>
                                    <td className="dash-bar-cell">
                                        <span className="dash-bar" style={{ width: `${(p.views / mostViews) * 100}%` }} />
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </>
            )}

            <p className="dash-note">
                Sales are what customers paid, less refunds. Test orders and cancelled orders are left out.
                {data.visitsSince && ` Visits have been counted since ${dayLabel(data.visitsSince)}.`}
                {' '}Some browsers block counting, so real visits are a little higher.
                {unreported > 0 && ` ${many(unreported, 'ORDER')} did not reach Meta, so sales in its ads report read low.`}
            </p>
        </>
    );
};

const Dashboard = () => {
    const [token, setToken] = useState(() => {
        try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
    });
    const [input, setInput] = useState('');
    const [view, setView] = useState('overview');
    const [days, setDays] = useState(30);
    const [data, setData] = useState(null);
    const [error, setError] = useState('');

    const signOut = (why = '') => {
        try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
        setToken('');
        setInput('');
        setData(null);
        setError(why);
    };

    // A reply that lands after another period was picked is dropped.
    useEffect(() => {
        if (!token || view !== 'overview') return undefined;
        let current = true;
        adminAPI.funnel(token, days)
            .then((next) => { if (current) { setData(next); setError(''); } })
            .catch((err) => {
                if (!current) return;
                if (err.status === 401) signOut(err.message);
                else setError(err.message);
            });
        return () => { current = false; };
    }, [token, days, view]);

    if (!token) {
        return (
            <div className="dash-page">
                <form
                    className="dash-gate"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!input.trim()) return;
                        try { localStorage.setItem(TOKEN_KEY, input.trim()); } catch { /* ignore */ }
                        setError('');
                        setView('overview');
                        setToken(input.trim());
                    }}
                >
                    <h1 className="dash-title">DASHBOARD</h1>
                    <input
                        className="dash-input"
                        type="password"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        placeholder="PASSWORD"
                        aria-label="Dashboard password"
                        autoFocus
                    />
                    <button className="dash-btn" type="submit">SIGN IN</button>
                    {error && <p className="dash-error" role="alert">{error}</p>}
                </form>
            </div>
        );
    }

    const tab = (v) => (
        <button key={v} className={`dash-tab${view === v ? ' is-active' : ''}`} aria-current={view === v ? 'page' : undefined}
            onClick={() => { setError(''); setView(v); }}>{v.toUpperCase()}</button>
    );
    const loading = !error && data?.days !== days;

    return (
        <div className="dash-page">
            <nav className="dash-tabs" aria-label="Dashboard">
                {VIEWS.map(tab)}
                <span className="dash-tabs-tools">
                    {TOOLS.map(tab)}
                    <button className="dash-tab" onClick={() => signOut()}>SIGN OUT</button>
                </span>
            </nav>
            <div className="dash-head">
                <h1 className="dash-title">{view.toUpperCase()}</h1>
                {view === 'overview' && (
                    <div className="dash-range">
                        {RANGES.map(([d, label]) => (
                            <button key={d} className={`dash-range-btn${days === d ? ' is-active' : ''}`} onClick={() => setDays(d)}>{label}</button>
                        ))}
                    </div>
                )}
            </div>

            {view === 'returns' && <AdminReturns token={token} />}
            {view === 'orders' && <AdminOrders token={token} />}
            {view === 'products' && <AdminProducts token={token} />}
            {view === 'feedback' && <AdminFeedback token={token} />}
            {view === 'newsletter' && <AdminNewsletter token={token} />}
            {view === 'discounts' && <AdminDiscounts token={token} />}
            {view === 'passwords' && <AdminPasswords token={token} />}
            {view === 'emails' && <AdminEmails token={token} />}

            {/* Scoped to the overview: the other views report their own. */}
            {view === 'overview' && error && <p className="dash-error" role="alert">{error}</p>}
            {view === 'overview' && loading && <p className="dash-note">LOADING…</p>}
            {view === 'overview' && !loading && !error && <Overview data={data} />}
        </div>
    );
};

export default Dashboard;
