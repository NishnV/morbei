import React from 'react';
import { Link } from 'react-router-dom';
import './Returns.css';
import { BUSINESS, addressLines } from '../data/business';

const Returns = () => {
    return (
        <div className="re-page">
            <div className="re-header">
                <h1 className="re-title">Returns &amp; Exchanges</h1>
                <div className="re-rule" />
            </div>

            <p className="re-intro">
                At MORBEI, we want you to love every purchase you made. If you're not completely
                satisfied, we're here to help with an easy return or exchange process.
            </p>

            <section className="re-section">
                <h2 className="re-section-title">Return &amp; Exchange Eligibility</h2>
                <p className="re-body">– Returns and exchanges can be requested within 7 days of receiving your order.</p>
                <p className="re-body">– Items must be unused, unwashed, unworn, and in their original condition with all tags and original packaging intact.</p>
                <p className="re-body">– Products that are damaged due to misuse, washing, or normal wear and tear are not eligible for return or exchange.</p>
                <p className="re-body">– Items purchased during clearance sales, promotional offers, or marked as Final Sale are not eligible for return or exchange unless they arrive damaged or incorrect.</p>
            </section>

            <section className="re-section">
                <h2 className="re-section-title">How to Request a Return or Exchange</h2>
                <p className="re-body">To request a return or exchange:</p>
                <ol className="re-list">
                    <li>
                        Go to your profile, navigate to track orders, and click the return
                        button next to the product you wish to return or exchange.
                    </li>
                    <li>
                        You will be redirected to the{' '}
                        <Link className="re-link" to="/returns/request">returns &amp; exchanges page</Link>,
                        where you can provide the required details and submit your request.
                        Our team will review your request and process it within 24 hours.
                    </li>
                    <li>
                        Once approved, we will arrange a pickup. After receiving and
                        inspecting the returned product, we will initiate your refund or
                        process your exchange accordingly.
                    </li>
                </ol>
                <p className="re-body">
                    No account? You can also reach the{' '}
                    <Link className="re-link" to="/returns/request">form</Link> directly and
                    find your order with its number and the email you ordered with.
                </p>
            </section>

            <section className="re-section">
                <h2 className="re-section-title">Getting the Item Back to Us</h2>
                <p className="re-body">
                    Once your request is approved we will do one of two things, and the
                    approval email will say which.
                </p>
                <p className="re-body">
                    <strong>We arrange a pickup.</strong> Where your pincode is serviceable,
                    we book a reverse pickup and send you the tracking details. Keep the
                    piece unworn, with its tags and original packaging, ready to hand over.
                </p>
                <p className="re-body">
                    <strong>You post it to us.</strong> Where a pickup is not available,
                    send it to the address below and reply to the approval email with the
                    courier and tracking number so we know to expect it.
                </p>
                <p className="re-body">
                    {addressLines().map((line) => <React.Fragment key={line}>{line}<br /></React.Fragment>)}
                    <a className="re-link" href={`tel:${BUSINESS.support.phoneHref}`}>{BUSINESS.support.phone}</a>
                </p>
                <p className="re-body">
                    Please do not send anything back before your request is approved — we
                    cannot match an unexpected parcel to an order. Refunds and replacements
                    are issued once the piece reaches us and has been checked, usually
                    within two working days of arrival.
                </p>
            </section>

            <section className="re-section">
                <h2 className="re-section-title">Exchanges</h2>
                <p className="re-body">Exchanges are subject to product availability. If your requested size or item is unavailable, you may choose:</p>
                <p className="re-body">– Store credit, or</p>
                <p className="re-body">– A refund (if applicable).</p>
            </section>

            <section className="re-section">
                <h2 className="re-section-title">Refunds</h2>
                <p className="re-body">– Once we receive and inspect the returned item, we will notify you of the approval status.</p>
                <p className="re-body">– Approved refunds will be processed to your original payment method within 5–7 business days.</p>
            </section>

            <section className="re-section">
                <h2 className="re-section-title">Damaged or Incorrect Items</h2>
                <p className="re-body">
                    If you receive a damaged, defective, or incorrect item, please contact us
                    within 48 hours of delivery with clear photos or an unboxing video. We will
                    resolve the issue by offering a replacement or refund after verification.
                </p>
            </section>

            <section className="re-section">
                <h2 className="re-section-title">Cancellation Policy</h2>
                <p className="re-body">
                    Orders can be cancelled only before they are shipped. Once an order has been
                    dispatched, it cannot be cancelled.
                </p>
            </section>

            <section className="re-section">
                <h2 className="re-section-title">Contact Us</h2>
                <p className="re-body">For any questions regarding returns or exchanges, please contact us:</p>
                <p className="re-body re-contact">
                    Email: info@morbei.com<br />
                    Phone: +91 9952228533<br />
                    Instagram: @shopmorbei
                </p>
                <p className="re-body">
                    We're committed to making your shopping experience with MORBEI simple,
                    transparent, and enjoyable.
                </p>
            </section>
        </div>
    );
};

export default Returns;
