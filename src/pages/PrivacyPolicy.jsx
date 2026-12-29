import React from 'react';
import './PrivacyPolicy.css';
import LEGAL from '../generated/legal-updated.json';

const PrivacyPolicy = () => {
    return (
        <div className="pp-page">
            <div className="pp-header">
                <h1 className="pp-title">Privacy Policy</h1>
                <p className="pp-updated">Last Updated on {LEGAL.privacy.date}</p>
                <div className="pp-rule" />
            </div>

            <p className="pp-intro">
                At MORBEI, we value your privacy and are committed to protecting your personal
                information. This Privacy Policy explains how we collect, use, disclose, and
                safeguard your information when you visit our website, make a purchase, contact
                us, or interact with our services. By using our website, you agree to the
                collection and use of your information in accordance with this Privacy Policy.
            </p>

            <section className="pp-section">
                <h2 className="pp-section-title">1. Information We Collect</h2>

                <h3 className="pp-sub-title">Personal Information</h3>
                <p className="pp-body">
                    When you interact with MORBEI, whether by creating an account, placing an
                    order, subscribing to our newsletter, contacting customer support, or browsing
                    our website, we may collect personal information that you voluntarily provide.
                    This may include your full name, email address, mobile or telephone number,
                    shipping and billing addresses, city, state or province, postal or ZIP code,
                    country or region. We may also collect information related to your purchases,
                    including your order history, transaction details, delivery preferences,
                    product selections, wishlist items, shopping cart contents, returns or
                    exchanges, and records of any communications you have with our customer support
                    team. If you choose to create an account with us, we may collect your account
                    credentials and preferences to provide a more personalized shopping experience.
                    If you choose to sign in with Google, we receive your name, email address, and
                    a Google account identifier from Google, and use them only to create your
                    account and sign you in.
                    This information enables us to process your orders, deliver products,
                    communicate with you about your purchases, provide customer support, improve
                    our services, and comply with applicable legal and regulatory obligations.
                </p>

                <h3 className="pp-sub-title">Payment Information</h3>
                <p className="pp-body">
                    Payments made on MORBEI are securely processed through trusted third-party
                    payment providers. We do not store or have access to your complete debit card,
                    credit card, UPI, or banking information.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">2. How We Use Your Information</h2>
                <p className="pp-body">
                    At MORBEI, we use the personal information you provide solely to operate our
                    business and deliver a seamless shopping experience. Your information is used
                    to process and fulfill your orders, verify and complete payments, arrange
                    shipping and delivery, communicate with you regarding your purchases, respond
                    to your inquiries, provide customer support, process returns, exchanges, and
                    refunds, and comply with applicable legal, tax, and regulatory obligations. We
                    may also use your information to improve our products, services, and overall
                    customer experience, personalize your interactions with our brand, detect and
                    prevent fraudulent or unauthorized transactions, and maintain the security and
                    integrity of our business operations. With your consent, where required by
                    applicable law, we may send you promotional emails, newsletters, product
                    launches, exclusive offers, and other marketing communications. You may opt
                    out of receiving marketing communications at any time by clicking the
                    unsubscribe link in our emails or by contacting us directly. MORBEI does not
                    independently collect or store technical browsing information for its own
                    purposes; however, certain technical or analytical information may be processed
                    automatically by our website platform and trusted third-party service providers
                    to enable the secure operation and functionality of our online store.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">3. Cookies &amp; Similar Technologies</h2>
                <p className="pp-body">
                    Our website uses cookies and similar technologies to enhance your browsing
                    experience and ensure the proper functionality of our online store. Cookies
                    help us remember your preferences, maintain your shopping cart during your
                    visit, enable secure account access where applicable, and improve the overall
                    performance and functionality of our website. We and our trusted third-party
                    service providers may also use cookies and similar technologies to understand
                    how visitors interact with our website, measure the effectiveness of our
                    marketing and advertising campaigns, analyze website traffic and usage
                    patterns, and deliver a more personalized shopping experience. Most web
                    browsers automatically accept cookies; however, you may choose to disable or
                    manage cookies through your browser settings. Please note that disabling
                    cookies may affect the availability or functionality of certain features and
                    services on our website.
                </p>
                {/* This section used to point the reader at their browser
                    settings, which does nothing about either script — and
                    both ran before the page rendered, so there was no point
                    at which a choice could have been made. Now they are named,
                    and neither loads until asked. */}
                <p className="pp-body">
                    Specifically, we use the <strong>Meta Pixel</strong> (Meta Platforms, Inc.) to
                    measure the effectiveness of our advertising, and <strong>Microsoft Clarity</strong>{' '}
                    (Microsoft Corporation) to understand how our pages are used, which includes
                    recording how a visit moves through the site. Neither is loaded until you
                    agree to it: you are asked on your first visit, and declining means neither
                    script is requested at all. Both involve a transfer of information outside
                    India under the terms those providers publish.
                </p>
                <p className="pp-body">
                    Separately, we count visits on our own servers in order to know which pages
                    are seen and where a purchase is abandoned. That record holds no name, email
                    address, IP address or device identifier, and is not shared with anyone. It
                    continues regardless of the choice above.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">4. How We Share Your Information</h2>
                <p className="pp-body">
                    At MORBEI, we respect your privacy and do not sell, rent, or trade your
                    personal information to any third party for their own purposes. We may share
                    your information only when necessary to provide our services, complete your
                    transactions, improve our operations, or comply with legal obligations. This
                    may include sharing relevant information with trusted service providers such
                    as payment gateways for processing secure transactions, shipping and courier
                    partners for order delivery, fulfillment providers for managing and dispatching
                    orders, website hosting and technology providers for maintaining our online
                    store, analytics providers for understanding website performance and customer
                    interactions, marketing platforms for communicating relevant updates and offers
                    where permitted, and customer support tools to help us respond to your
                    inquiries. We may also disclose your information to legal, regulatory, or
                    government authorities when required by applicable laws, regulations, legal
                    processes, or official requests. All third-party service providers we work
                    with are required to handle your information securely and use it only for the
                    specific purposes for which it has been shared.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">6. Data Security</h2>
                <p className="pp-body">
                    We implement reasonable administrative, technical, and organizational security
                    measures designed to protect your personal information from unauthorized
                    access, loss, misuse, alteration, or disclosure.
                </p>
                <p className="pp-body">
                    Despite our efforts, no method of internet transmission or electronic storage
                    is completely secure. Therefore, we cannot guarantee absolute security.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">7. Data Retention</h2>
                <p className="pp-body">
                    At MORBEI, we retain your personal information only for as long as necessary
                    to fulfill the purposes for which it was collected and to meet our business,
                    legal, accounting, and regulatory obligations. This includes keeping
                    information required to process and complete your orders, provide customer
                    support, manage returns, exchanges, and refunds, maintain accurate business
                    records, comply with tax and legal requirements, prevent fraudulent activities,
                    and resolve any disputes or enforce our agreements. Once your information is
                    no longer required for these purposes, we will take reasonable steps to
                    securely delete, remove, or anonymize it in accordance with applicable laws
                    and our internal data management practices.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">8. Marketing Communications</h2>
                <p className="pp-body">
                    If you choose to subscribe to MORBEI's newsletter, promotional updates, or
                    other marketing communications, we may use your contact information to share
                    updates about our latest collections, new arrivals, exclusive offers, product
                    launches, restock notifications, special promotions, seasonal campaigns, and
                    other brand-related announcements that may be of interest to you. We aim to
                    provide relevant and meaningful communications while respecting your privacy.
                    You can choose to stop receiving marketing communications from us at any time
                    by using the unsubscribe option provided in our emails or by contacting us
                    directly. Please note that even if you opt out of marketing communications,
                    we may still send you essential service-related messages, such as order
                    confirmations, shipping updates, payment notifications, and other
                    communications necessary to complete your transactions.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">9. Third-Party Services</h2>
                <p className="pp-body">
                    Our website may contain links to third-party websites or services.
                </p>
                <p className="pp-body">
                    We are not responsible for the privacy practices, content, or security of
                    those external websites. We encourage you to review their privacy policies
                    before sharing personal information.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">10. Children's Privacy</h2>
                <p className="pp-body">
                    Morbei's products and services are not intended for children under the age
                    of 18.
                </p>
                <p className="pp-body">
                    We do not knowingly collect personal information from children. If we become
                    aware that such information has been collected, we will take reasonable steps
                    to delete it.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">11. Your Privacy Rights</h2>
                <p className="pp-body">
                    Depending on your location and the applicable privacy laws, you may have
                    certain rights regarding the personal information we hold about you. These
                    rights may include the ability to access the personal information we have
                    collected, request corrections or updates to inaccurate or incomplete
                    information, request the deletion of your personal information where legally
                    permitted, withdraw your consent for certain types of processing where consent
                    is the basis for processing, object to specific uses of your information, and
                    request a copy of your personal information in a structured format where
                    required by applicable law. To exercise any of these rights or to make a
                    privacy-related request, please contact MORBEI using the contact details
                    provided in this Privacy Policy. We will review and respond to your request
                    within the timeframe required by applicable laws.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">12. Payment Security</h2>
                <p className="pp-body">
                    MORBEI does not store complete payment card information.
                </p>
                <p className="pp-body">
                    All payment transactions are securely processed through trusted third-party
                    payment providers using industry-standard encryption and security protocols.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">13. Fraud Prevention</h2>
                <p className="pp-body">
                    To protect our customers, our business, and the security of our services,
                    MORBEI may use the information collected from you to verify identities,
                    validate transactions, detect and prevent fraudulent activities, prevent
                    unauthorized purchases, and investigate suspicious or potentially harmful
                    activity. We may review orders and account activity to identify unusual
                    patterns or security risks. Orders that are suspected of being fraudulent or
                    requiring additional verification may be delayed, placed on hold, cancelled,
                    or declined to help protect both our customers and our business from
                    unauthorized transactions.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">14. Changes to This Privacy Policy</h2>
                <p className="pp-body">
                    We may update this Privacy Policy from time to time to reflect changes in our
                    business, technology, legal requirements, or services.
                </p>
                <p className="pp-body">
                    The updated version will always be posted on this page with the revised "Last
                    Updated" date.
                </p>
                <p className="pp-body">
                    Continued use of our website after changes are posted constitutes acceptance
                    of the updated Privacy Policy.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">16. Consent</h2>
                <p className="pp-body">
                    By accessing our website, placing an order, creating an account, or using our
                    services, you acknowledge that you have read, understood, and agree to this
                    Privacy Policy.
                </p>
            </section>

            <section className="pp-section">
                <h2 className="pp-section-title">Contact Us</h2>
                <p className="pp-body">
                    If you have any questions, concerns, or requests regarding this Privacy Policy
                    or the way your personal information is handled, please contact us:
                </p>
                <p className="pp-body pp-contact">
                    Morbei<br />
                    Email: info@morbei.com<br />
                    Phone: +91 9952228533<br />
                    Instagram: @shopmorbei<br />
                    Opening Hours: Mon to Sat: 11:00am – 5:00pm
                </p>
            </section>
        </div>
    );
};

export default PrivacyPolicy;
