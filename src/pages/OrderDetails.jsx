import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ordersAPI, shippingAPI } from '../lib/api';
import Modal from '../components/ui/Modal';
import './Checkout.css';
import { shopifyImage } from '../utils/shopifyImage';
import { getDeliveryOption, deliveryDates, deliveryDay } from '../data/delivery';
import { FULFILLMENT_STEPS, getStatusIndex, canReturn, returnWindow } from '../utils/orderStatus';

const OrderDetails = () => {
    const [orders, setOrders] = useState([]);
    // Seeded from the token rather than switched off inside the effect:
    // with no session there is nothing to load and no render to wait for.
    const [loading, setLoading] = useState(Boolean(localStorage.getItem('morbei_token')));
    const [error, setError] = useState(null);
    // { type: 'cancel', orderId } | { type: 'notice', title, message } | null
    const [modal, setModal] = useState(null);
    const token = localStorage.getItem('morbei_token');

    useEffect(() => {
        if (!token) return;
        ordersAPI.list()
            .then(setOrders)
            .catch(e => setError(e.message))
            .finally(() => setLoading(false));
    }, [token]);

    const confirmCancel = async () => {
        const orderId = modal?.orderId;
        setModal(null);
        if (!orderId) return;
        try {
            const res = await shippingAPI.cancel(orderId);
            setOrders(prev => prev.map(o => o.id === orderId
                ? { ...o, status: 'cancelled', refundId: res.refunded ? 'pending' : null }
                : o));
            if (res.refunded) {
                setModal({
                    type: 'notice',
                    title: 'ORDER CANCELLED',
                    message: `A REFUND OF RS. ${Math.round(res.refundAmount).toLocaleString('en-IN')} HAS BEEN INITIATED TO YOUR ORIGINAL PAYMENT METHOD.`,
                });
            }
        } catch (e) {
            setModal({ type: 'notice', title: 'CANCELLATION FAILED', message: e.message });
        }
    };

    if (loading) {
        return (
            <div className="order-details-page order-history-page">
                <div className="order-details-container">
                    <h1 className="order-details-header reveal reveal-up">ORDER DETAILS</h1>
                    <p style={{ textAlign: 'center', padding: '4rem 0', letterSpacing: '0.1em', fontSize: '0.85rem' }}>LOADING YOUR ORDERS...</p>
                </div>
            </div>
        );
    }

    // The fetch failed. This was captured into state and never rendered, so
    // a dropped request showed an empty order history — the same conflation
    // the shop grid had.
    if (error) {
        return (
            <div className="order-details-page order-history-page">
                <div className="order-details-container">
                    <h1 className="order-details-header reveal reveal-up">ORDER DETAILS</h1>
                    <div style={{ textAlign: 'center', padding: '4rem 0' }}>
                        <p style={{ letterSpacing: '0.1em', fontSize: '0.85rem' }}>WE COULDN&apos;T LOAD YOUR ORDERS</p>
                        <p style={{ letterSpacing: '0.1em', fontSize: '0.7rem', opacity: 0.6, marginTop: '0.75rem' }}>
                            YOUR ORDERS ARE SAFE — THIS IS A PROBLEM AT OUR END.
                        </p>
                        <button
                            type="button"
                            onClick={() => window.location.reload()}
                            style={{ marginTop: '2rem', background: 'none', border: 0, color: 'inherit', cursor: 'pointer', textDecoration: 'underline', fontSize: '0.75rem', letterSpacing: '0.15em' }}
                        >
                            TRY AGAIN
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    if (!token) {
        return (
            <div className="order-details-page order-history-page">
                <div className="order-details-container">
                    <h1 className="order-details-header reveal reveal-up">ORDER DETAILS</h1>
                    <div style={{ textAlign: 'center', padding: '4rem 0' }}>
                        <p style={{ letterSpacing: '0.1em', fontSize: '0.85rem', marginBottom: '2rem' }}>PLEASE LOG IN TO VIEW YOUR ORDERS</p>
                        <Link to="/profile" style={{ textDecoration: 'underline', letterSpacing: '0.15em', fontSize: '0.8rem' }}>LOGIN</Link>
                    </div>
                </div>
            </div>
        );
    }

    if (orders.length === 0) {
        return (
            <div className="order-details-page order-history-page">
                <div className="order-details-container">
                    <h1 className="order-details-header reveal reveal-up">ORDER DETAILS</h1>
                    <div style={{ textAlign: 'center', padding: '4rem 0' }}>
                        <p style={{ letterSpacing: '0.1em', fontSize: '0.85rem', marginBottom: '2rem' }}>YOU HAVEN'T PLACED ANY ORDERS YET</p>
                        <Link to="/shop/all" style={{ textDecoration: 'underline', letterSpacing: '0.15em', fontSize: '0.8rem' }}>START SHOPPING</Link>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="order-details-page order-history-page">
            <div className="order-details-container">
                <h1 className="order-details-header reveal reveal-up">ORDER DETAILS</h1>

                <div className="order-items-list-v3">
                    {orders.map((order) => {
                        const items = order.items || [];
                        const statusIdx = getStatusIndex(order);
                        const addr = order.shippingAddress || {};

                        const handleCancel = () => setModal({ type: 'cancel', orderId: order.id });

                        return (
                            <div key={order.id} className="order-item-block reveal reveal-up">
                                {/* Left — all products in the order + a single action */}
                                <div className="order-item-left">
                                    <div className="order-products-stack">
                                        {items.map((item, idx) => (
                                            <div key={idx} className="order-item-main-info">
                                                <img src={shopifyImage(item.image || '/placeholder.png', 200)} loading="lazy" decoding="async" alt={item.title} className="order-item-img" />
                                                <div className="order-item-texts">
                                                    <h3 className="order-item-name">{item.title}</h3>
                                                    {item.selectedOptions && (
                                                        <span className="order-item-sub">
                                                            {item.selectedOptions.map(o => o.value).join(' | ')}
                                                        </span>
                                                    )}
                                                    <span className="order-item-sub">QTY {item.quantity}</span>
                                                    <span className="order-item-sub">RS. {Math.round(item.price * item.quantity).toLocaleString('en-IN')}</span>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                    {/* RETURN / EXCHANGE goes straight to the form. It used to
                                        land on the policy page, leaving the customer to find the
                                        form from there — and that page now tells them this button
                                        takes them to it. */}
                                    {order.status === 'cancelled' ? (
                                        <span className="order-item-sub" style={{ color: '#ff4444' }}>
                                            CANCELLED{order.refundId ? ' · REFUNDED' : ''}
                                        </span>
                                    ) : canReturn(order) ? (
                                        // Past the window the button is shown
                                        // but spent: dimmed, unclickable, and
                                        // saying why. Hiding it instead would
                                        // leave a customer who remembers it
                                        // hunting for something that is no
                                        // longer there, and leaving it live
                                        // sent them to a form the server then
                                        // refused.
                                        returnWindow(order).open ? (
                                            <Link
                                                to={`/returns/request?order=${encodeURIComponent(order.orderNumber)}`}
                                                className="cancel-order-btn return-exchange-btn"
                                            >
                                                RETURN / EXCHANGE
                                            </Link>
                                        ) : (
                                            <div className="return-window-closed">
                                                <span
                                                    className="cancel-order-btn return-exchange-btn is-spent"
                                                    aria-disabled="true"
                                                >
                                                    RETURN / EXCHANGE
                                                </span>
                                                <span className="order-item-sub">
                                                    RETURN WINDOW CLOSED
                                                    {returnWindow(order).closesOn
                                                        ? ` ${returnWindow(order).closesOn.toLocaleDateString('en-GB',
                                                            { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase()}`
                                                        : ''}
                                                </span>
                                            </div>
                                        )
                                    ) : statusIdx === 0 && !order.isReplacement ? (
                                        <button className="cancel-order-btn" onClick={handleCancel}>CANCEL</button>
                                    ) : null}
                                </div>

                                {/* Middle — Address */}
                                {addr.firstName && (
                                    <div className="order-item-shipping-info">
                                        <div className="address-details">
                                            <strong>{addr.firstName} {addr.lastName}</strong>
                                            <p>{addr.address}</p>
                                            <p>{addr.state} {addr.zip}, {addr.country}</p>
                                            {addr.phone && <p>{addr.phone}</p>}
                                            {addr.email && <p style={{ textTransform: 'lowercase' }}>{addr.email}</p>}
                                        </div>
                                    </div>
                                )}

                                {/* Right — Tracker */}
                                <div className="order-progress-block">
                                    <div className="order-tracker-v3">
                                        {FULFILLMENT_STEPS.map((label, sIdx) => (
                                            <div key={label} className="tracker-node">
                                                <div className={`tracker-dot ${sIdx <= statusIdx ? 'active' : ''}`}></div>
                                                <span className={`tracker-label ${sIdx <= statusIdx ? 'active' : ''}`}>{label}</span>
                                                {sIdx < FULFILLMENT_STEPS.length - 1 && <div className="tracker-line"></div>}
                                            </div>
                                        ))}
                                    </div>
                                    {/* Once delivered, the parcel is not looked
                                        up again, so there are no tracking fields
                                        left to show — and an estimate is no use
                                        after the thing has arrived. */}
                                    {order.deliveredAt ? (
                                        <span className="est-delivery-badge">
                                            DELIVERED {new Date(order.deliveredAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase()}
                                        </span>
                                    ) : order.trackingNumber ? (
                                        <div className="order-tracking-info">
                                            {order.trackingCompany && (
                                                <span className="est-delivery-badge">{order.trackingCompany}</span>
                                            )}
                                            {order.trackingUrl ? (
                                                <a
                                                    href={order.trackingUrl}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    className="order-tracking-link"
                                                >
                                                    TRACK {order.trackingNumber}
                                                </a>
                                            ) : (
                                                <span className="est-delivery-badge">AWB {order.trackingNumber}</span>
                                            )}
                                            {order.estimatedDelivery && (
                                                <span className="est-delivery-badge">ESTIMATED DELIVERY BY {deliveryDay(order.estimatedDelivery)}</span>
                                            )}
                                        </div>
                                    ) : (
                                        <span className="est-delivery-badge">
                                            ESTIMATED DELIVERY {order.estimatedDelivery
                                                ? `BY ${deliveryDay(order.estimatedDelivery)}`
                                                : deliveryDates(getDeliveryOption(order.shippingMethod), order.createdAt || new Date())}
                                        </span>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>

            <Modal
                open={modal?.type === 'cancel'}
                title="CANCEL THIS ORDER?"
                message="ANY PAYMENT WILL BE REFUNDED TO YOUR ORIGINAL PAYMENT METHOD WITHIN 5–7 BUSINESS DAYS."
                confirmLabel="YES, CANCEL ORDER"
                cancelLabel="KEEP ORDER"
                onConfirm={confirmCancel}
                onClose={() => setModal(null)}
            />
            <Modal
                open={modal?.type === 'notice'}
                title={modal?.title}
                message={modal?.message}
                confirmLabel="OK"
                onConfirm={() => setModal(null)}
                onClose={() => setModal(null)}
            />
        </div>
    );
};

export default OrderDetails;
