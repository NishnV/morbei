import pg from 'pg';

const { Pool } = pg;

// Railway's private-network DATABASE_URL needs no SSL; public proxy URLs do.
const connectionString = process.env.DATABASE_URL;
const needsSsl = /sslmode=require|proxy\.rlwy\.net|supabase\.co/.test(connectionString || '');

export const pool = new Pool({
    connectionString,
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
    max: 10,
    // Without timeouts a single hung query holds one of only ten connections
    // indefinitely; enough of them and the whole API stops responding while
    // looking perfectly healthy.
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 10000,
    query_timeout: 10000,
});

// Without this, an error on an idle client (e.g. the DB restarting)
// is an unhandled 'error' event and crashes the whole process.
pool.on('error', (err) => {
    console.error('Unexpected error on idle Postgres client:', err.message);
});

/** Return the first row, or undefined. */
export async function get(text, params = []) {
    const result = await pool.query(text, params);
    return result.rows[0];
}

/** Return all rows. */
export async function all(text, params = []) {
    const result = await pool.query(text, params);
    return result.rows;
}

/** Run a statement; returns { rowCount, rows } (use RETURNING for inserted ids). */
export async function run(text, params = []) {
    return pool.query(text, params);
}

/** Run a set of statements inside a transaction. */
export async function withTransaction(fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

export async function initDB() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            first_name TEXT NOT NULL DEFAULT '',
            last_name TEXT NOT NULL DEFAULT '',
            phone TEXT DEFAULT '',
            created_at TIMESTAMPTZ DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS orders (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id),
            razorpay_order_id TEXT,
            razorpay_payment_id TEXT,
            shopify_order_id TEXT,
            shiprocket_order_id TEXT,
            shiprocket_awb TEXT,
            status TEXT DEFAULT 'pending',
            total_amount BIGINT NOT NULL,
            shipping_method TEXT DEFAULT 'standard',
            shipping_address TEXT,
            items TEXT,
            created_at TIMESTAMPTZ DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_orders_user ON orders (user_id);
        CREATE INDEX IF NOT EXISTS idx_orders_razorpay ON orders (razorpay_order_id);

        -- The reconciler sweeps unsettled orders hourly; without this it table-scans.
        CREATE INDEX IF NOT EXISTS idx_orders_unsettled ON orders (created_at)
            WHERE status IN ('pending', 'processing');

        -- Records the Razorpay refund issued when an order is cancelled.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_id TEXT;

        -- When fulfillPaidOrder last claimed this order (status → 'processing').
        -- Staleness of a claim MUST be measured from this, never from created_at:
        -- a customer can spend 10 minutes in the Razorpay flow, so created_at
        -- says nothing about whether a claim is still being worked on. NULL on
        -- rows claimed before this column existed — treated as "don't fast-release".
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

        -- The sequential, customer-facing order number (#1001, #1002…). Given
        -- out by Shopify until stock and orders moved here, and by shop_mode since.
        -- shopify_order_id is the internal 13-digit id — never show that to customers.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS shopify_order_number BIGINT;

        -- Bumping this invalidates every JWT already issued to the user.
        -- Without it, logout only clears the client's copy and the token stays
        -- valid server-side for its full lifetime.
        ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;

        -- Our own password hash, kept so that leaving Shopify does not lock
        -- every customer out. Shopify will not export its hashes, and this
        -- store has never had any of its own: the password column above
        -- holds only the sentinels '!guest' and '!shopify'.
        --
        -- Written at signup, where the plaintext already passes through this
        -- server on its way to Shopify. Nothing authenticates against it yet
        -- — login is still Shopify's — so it accumulates quietly until the
        -- day it is needed, which is the only way to have it for most
        -- customers by then. NULL simply means we do not have one for that
        -- person; they choose one with an emailed code when they sign in.
        ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash_set_at TIMESTAMPTZ;
        -- Google's own number for whoever signs in with Google. Theirs for
        -- good, unlike the address on their Google account.
        ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT;
        CREATE UNIQUE INDEX IF NOT EXISTS users_google_id ON users (google_id) WHERE google_id IS NOT NULL;

        -- One-time links for the password reset email.
        --
        -- The token is stored hashed, for the same reason the password is:
        -- a copy of this table should not be a set of working links into
        -- customer accounts. Single use, because a link that still works
        -- after the password is set is a standing key sitting in an inbox
        -- -- and inboxes are forwarded, shared and breached.
        CREATE TABLE IF NOT EXISTS password_setup_tokens (
            token_hash TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            expires_at TIMESTAMPTZ NOT NULL,
            used_at TIMESTAMPTZ,
            sent_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS password_setup_tokens_email_idx
            ON password_setup_tokens (email);

        -- How the delivery email's five faces are answered.
        --
        -- One row per order, not per click: a customer who taps a face and
        -- then changes their mind on the page should leave one rating, not
        -- two. The order is the key, so a second submission replaces the
        -- first rather than stacking.
        CREATE TABLE IF NOT EXISTS order_feedback (
            order_id INTEGER PRIMARY KEY REFERENCES orders(id),
            rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
            comment TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        -- 'tap': saved the moment a face in the email was opened. 'page': the
        -- customer pressed SUBMIT. 'scan': different faces opened within ten
        -- seconds, which is a mail scanner vetting every link, not a person —
        -- hidden, and replaced by the next real tap. A tap never overwrites a
        -- submitted answer, and only a submitted one reaches Slack. Rows from
        -- before this column were all submitted, hence the default.
        ALTER TABLE order_feedback ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'page';

        CREATE TABLE IF NOT EXISTS contact_submissions (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            name TEXT, email TEXT, subject TEXT, message TEXT,
            created_at TIMESTAMPTZ DEFAULT now()
        );

        -- The contact form gained a phone field; without this the number a
        -- customer types is accepted by the browser and dropped on the floor.
        --
        -- Must stay BELOW the CREATE above. IF NOT EXISTS guards the column,
        -- not the table, so against an empty database this errored — and since
        -- the whole of initDB is one multi-statement query, Postgres treats it
        -- as a single transaction and rolled back every other statement with
        -- it. No tables, boot fails, Railway restarts, repeat. Production only
        -- survived because the table predated the ALTER; a restore into a new
        -- database could not start at all.
        ALTER TABLE contact_submissions ADD COLUMN IF NOT EXISTS phone TEXT;

        CREATE TABLE IF NOT EXISTS newsletter (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            created_at TIMESTAMPTZ DEFAULT now()
        );
        -- Consent provenance. Under the DPDP Act (and GDPR for any EU
        -- subscriber) you have to be able to show when and how consent was
        -- given, and honour its withdrawal — none of which the bare email
        -- column supported.
        ALTER TABLE newsletter ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'footer';
        ALTER TABLE newsletter ADD COLUMN IF NOT EXISTS consent_ip TEXT;
        ALTER TABLE newsletter ADD COLUMN IF NOT EXISTS unsubscribed_at TIMESTAMPTZ;

        -- Newsletters composed in the dashboard. content is the editor's
        -- fields as they were saved; tested_hash is the hash of the content
        -- a test was last sent for, so a send can require that the version
        -- going out is the version somebody looked at.
        CREATE TABLE IF NOT EXISTS newsletter_campaigns (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            content JSONB NOT NULL DEFAULT '{}'::jsonb,
            status TEXT NOT NULL DEFAULT 'draft',
            tested_hash TEXT,
            tested_at TIMESTAMPTZ,
            tested_to TEXT,
            sent_hash TEXT,
            api_base TEXT,
            last_error TEXT,
            started_at TIMESTAMPTZ,
            finished_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        -- Backgrounds uploaded for newsletters, to pick from again. ground is
        -- the picture's average colour. Taking one off the list leaves the
        -- file, because newsletters already sent still show it.
        CREATE TABLE IF NOT EXISTS newsletter_backgrounds (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            url TEXT UNIQUE NOT NULL,
            ground TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        -- One row per address per campaign, written before anything is sent.
        -- The unique key is what makes a send safe to resume after a crash,
        -- a redeploy or a provider limit: an address is either still queued
        -- or it is done, and nothing is ever queued twice.
        CREATE TABLE IF NOT EXISTS newsletter_deliveries (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            campaign_id INTEGER NOT NULL REFERENCES newsletter_campaigns(id),
            email TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued',
            error TEXT,
            provider_id TEXT,
            sent_at TIMESTAMPTZ,
            UNIQUE (campaign_id, email)
        );
        CREATE INDEX IF NOT EXISTS newsletter_deliveries_queue
            ON newsletter_deliveries (campaign_id, status, id);

        CREATE TABLE IF NOT EXISTS wishlist (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id),
            product_id TEXT NOT NULL,
            variant_id TEXT,
            product_data TEXT,
            created_at TIMESTAMPTZ DEFAULT now(),
            UNIQUE(user_id, product_id)
        );

        -- Funnel events, first-party. The same events go to Meta, but a large
        -- share of those never arrive: Safari's tracking prevention and ad
        -- blockers drop requests to facebook.com, and the gap is invisible
        -- from inside Events Manager. These rows come to our own domain, so
        -- the dashboard can show what actually happened.
        --
        -- No IP address and no user agent. visitor_id and session_id are
        -- random values the browser generates, which is all the funnel needs,
        -- and keeps this out of personal-data territory under the DPDP Act.
        CREATE TABLE IF NOT EXISTS site_events (
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            event TEXT NOT NULL,
            path TEXT,
            visitor_id TEXT,
            session_id TEXT,
            product_handle TEXT,
            value_rupees NUMERIC(12, 2),
            currency TEXT,
            event_id TEXT,
            created_at TIMESTAMPTZ DEFAULT now()
        );

        -- Every dashboard query is "this event, over this window".
        CREATE INDEX IF NOT EXISTS idx_site_events_event_created
            ON site_events (event, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_site_events_created
            ON site_events (created_at DESC);

        -- When the order actually reached the customer, which is what the
        -- seven-day return window runs from. Shopify will not simply tell us:
        -- fulfillment_status means shipped, and the delivered state lives on
        -- fulfillments[].shipment_status, which stays null unless a tracking
        -- number from a carrier Shopify can poll was attached. So this is
        -- filled from that status where it exists and set by hand otherwise.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;

        -- A ₹1 order placed by the owner to exercise the live payment path.
        -- Real in every respect except the amount charged, so it must be
        -- excluded from revenue and conversion figures rather than deleted.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT false;

        -- When the "your order has shipped" email went out. Shopify does not
        -- tell us when an order is fulfilled, so a sweep looks for newly
        -- fulfilled orders; this column is what stops it sending twice.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipped_email_at TIMESTAMPTZ;

        -- Set when Shopify answers 404 for this order's id: it was deleted
        -- there and will not come back. A definitive answer worth keeping, so
        -- the dashboard can stop offering actions that can never succeed.
        -- Says nothing about whether the sale was real — that is is_test.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS shopify_order_missing_at TIMESTAMPTZ;

        -- Which guest session placed this order. A guest session is issued on
        -- an email alone, so it must only ever see what it bought itself;
        -- without this, anyone who knew an address that had checked out as a
        -- guest could ask for a session and read that customer's whole
        -- history. Null for orders placed by a signed-in customer, who is
        -- scoped by user_id as before.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_session_id TEXT;
        CREATE INDEX IF NOT EXISTS idx_orders_guest_session ON orders (guest_session_id)
            WHERE guest_session_id IS NOT NULL;

        -- The guest order lookup and the returns lookup both match on an order
        -- number and a lower-cased email. Neither column was indexed for that:
        -- shopify_order_number had no index at all, and lower(email) cannot use
        -- the UNIQUE btree on users.email because the expression differs. Both
        -- endpoints seq-scanned two tables on every call — and both are
        -- callable without authentication. With statement_timeout at 10s that
        -- becomes a customer-visible timeout rather than a slow page.
        CREATE INDEX IF NOT EXISTS idx_orders_shopify_number ON orders (shopify_order_number);
        CREATE INDEX IF NOT EXISTS idx_users_lower_email ON users (lower(email));

        -- The hourly shipped-notice sweep. The partial index above covers
        -- unsettled orders and deliberately excludes 'paid', which is exactly
        -- what this one scans.
        CREATE INDEX IF NOT EXISTS idx_orders_awaiting_ship_email ON orders (created_at)
            WHERE status = 'paid' AND shipped_email_at IS NULL;

        -- Cancellation claim, kept apart from the status column for the same
        -- reason claimed_at is: overloading status as a mutex means a process
        -- that dies mid-cancel leaves the row in a state no transition
        -- accepts, and nothing can release it.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_claimed_at TIMESTAMPTZ;

        -- A free replacement raised for an exchange. The parent is kept so
        -- the two can be told apart in reporting — a replacement is not a
        -- second sale.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS replacement_for_order_id INTEGER;

        -- Where THIS order's mail goes, when that is not the account's
        -- address. Null for almost every order, and null means "use the
        -- account", so nothing changes for a row that never needed it.
        --
        -- It exists because a customer mistyped her address at checkout and
        -- every message for her order went nowhere. The address could not be
        -- corrected without editing the users row, which is her login
        -- identity: it could collide with a real account holding the correct
        -- address, it would rewrite every other order she had placed, and a
        -- later Shopify sign-in would upsert it straight back. Where an
        -- order's mail goes is a fact about the order, not about the account.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS email TEXT;

        -- What was taken off and what delivery cost, as charged. Written
        -- down because neither can be worked out later: a code can be
        -- switched off and the price of delivery changes.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_code TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_paise BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_paise BIGINT;
        CREATE INDEX IF NOT EXISTS orders_discount_code ON orders (discount_code) WHERE discount_code IS NOT NULL;

        -- Saved addresses; see services/address-book.js. addresses_copied_at
        -- is when a customer's were copied from Shopify, and until then
        -- Shopify's are the ones in use. match_key is what makes two entries
        -- the same address. (The live table also has addresses_imported_at,
        -- unused: the first copies could mark the wrong address as default,
        -- and a new column is what makes them be taken again.)
        ALTER TABLE users ADD COLUMN IF NOT EXISTS addresses_copied_at TIMESTAMPTZ;
        CREATE TABLE IF NOT EXISTS customer_addresses (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            first_name TEXT NOT NULL DEFAULT '',
            last_name TEXT NOT NULL DEFAULT '',
            address1 TEXT NOT NULL,
            address2 TEXT NOT NULL DEFAULT '',
            city TEXT NOT NULL DEFAULT '',
            province TEXT NOT NULL DEFAULT '',
            zip TEXT NOT NULL DEFAULT '',
            country TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            match_key TEXT NOT NULL,
            is_default BOOLEAN NOT NULL DEFAULT false,
            created_at TIMESTAMPTZ DEFAULT now(),
            UNIQUE (user_id, match_key)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_one_default
            ON customer_addresses (user_id) WHERE is_default;

        -- The catalogue, on its way out of Shopify; see services/catalogue.js.
        -- shopify_id stays on every row because orders, returns, bags and
        -- wishlists already refer to products by it. edited_at is set by the
        -- first change made in our dashboard, and a later copy from Shopify
        -- then leaves everything but the stock alone.
        CREATE TABLE IF NOT EXISTS products (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            shopify_id TEXT UNIQUE,
            handle TEXT UNIQUE NOT NULL,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'hidden' CHECK (status IN ('active', 'hidden')),
            description_html TEXT NOT NULL DEFAULT '',
            vendor TEXT NOT NULL DEFAULT '',
            product_type TEXT NOT NULL DEFAULT '',
            tags JSONB NOT NULL DEFAULT '[]',
            seo_title TEXT NOT NULL DEFAULT '',
            seo_description TEXT NOT NULL DEFAULT '',
            details JSONB NOT NULL DEFAULT '{}',
            colors JSONB NOT NULL DEFAULT '[]',
            version INTEGER NOT NULL DEFAULT 1,
            copied_at TIMESTAMPTZ,
            edited_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS product_variants (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            shopify_id TEXT UNIQUE,
            size TEXT NOT NULL DEFAULT '',
            color TEXT NOT NULL DEFAULT '',
            price_paise BIGINT NOT NULL CHECK (price_paise >= 0),
            compare_at_paise BIGINT,
            stock INTEGER NOT NULL DEFAULT 0,
            oversell BOOLEAN NOT NULL DEFAULT false,
            sku TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_product_variants_product ON product_variants (product_id);
        -- url is NULL until the photo is in our own storage.
        CREATE TABLE IF NOT EXISTS product_images (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            shopify_id TEXT,
            source_url TEXT,
            url TEXT,
            alt TEXT NOT NULL DEFAULT '',
            width INTEGER,
            height INTEGER,
            position INTEGER NOT NULL DEFAULT 0,
            UNIQUE (product_id, shopify_id)
        );
        -- What Shopify's version said last time, so a repeat copy that finds
        -- nothing new leaves the row, and anyone editing it, alone.
        ALTER TABLE products ADD COLUMN IF NOT EXISTS source_hash TEXT;
        -- Whether every size the shop shows has been made in advance.
        ALTER TABLE product_images ADD COLUMN IF NOT EXISTS sizes_made BOOLEAN NOT NULL DEFAULT false;
        CREATE TABLE IF NOT EXISTS collections (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            shopify_id TEXT UNIQUE,
            handle TEXT UNIQUE NOT NULL,
            title TEXT NOT NULL,
            description_html TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS collection_products (
            collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            position INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (collection_id, product_id)
        );

        -- The homepage and About photos. Empty until they are copied from
        -- Shopify, all at once; see services/site-photos.js.
        CREATE TABLE IF NOT EXISTS site_photos (
            slot TEXT PRIMARY KEY,
            url TEXT NOT NULL,
            alt TEXT NOT NULL DEFAULT '',
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        -- A homepage place can hold a video as well; show_video says which one
        -- the shop shows. The photo stays, for when a video cannot be played.
        ALTER TABLE site_photos ADD COLUMN IF NOT EXISTS video_url TEXT;
        ALTER TABLE site_photos ADD COLUMN IF NOT EXISTS video_width INTEGER;
        ALTER TABLE site_photos ADD COLUMN IF NOT EXISTS video_height INTEGER;
        ALTER TABLE site_photos ADD COLUMN IF NOT EXISTS show_video BOOLEAN NOT NULL DEFAULT false;

        -- Our own discount codes; see services/discount.js. value is a
        -- percentage, or paise when kind is 'amount'.
        CREATE TABLE IF NOT EXISTS discount_codes (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            code TEXT UNIQUE NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('percent', 'amount')),
            value INTEGER NOT NULL CHECK (value > 0),
            min_order_paise BIGINT NOT NULL DEFAULT 0,
            max_discount_paise BIGINT,
            ends_at TIMESTAMPTZ,
            max_uses INTEGER,
            once_per_customer BOOLEAN NOT NULL DEFAULT true,
            first_order_only BOOLEAN NOT NULL DEFAULT false,
            in_welcome_email BOOLEAN NOT NULL DEFAULT false,
            active BOOLEAN NOT NULL DEFAULT true,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        -- Whether the shopping bag lists it. A code meant for a few people is hidden there.
        ALTER TABLE discount_codes ADD COLUMN IF NOT EXISTS show_in_bag BOOLEAN NOT NULL DEFAULT true;

        -- When our own welcome email went out, and the claim that stops it
        -- going twice.
        --
        -- Backfilled below for everyone who already has a real account,
        -- because they have already had Shopify's version and a second
        -- welcome months later reads as a mistake. Guest rows are left NULL
        -- on purpose: a guest has never had an account, so when they make
        -- one, that is a genuine first welcome.
        -- Guarded on the column not existing, so the backfill runs exactly
        -- once. Written as ADD COLUMN IF NOT EXISTS plus a plain UPDATE, it
        -- would re-run on every boot — and a customer who signed up minutes
        -- before a deploy would be marked welcomed by the next restart and
        -- never receive the email at all.
        DO $do$
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM information_schema.columns
                 WHERE table_schema = current_schema()
                   AND table_name = 'users' AND column_name = 'welcomed_at'
            ) THEN
                ALTER TABLE users ADD COLUMN welcomed_at TIMESTAMPTZ;
                UPDATE users SET welcomed_at = created_at WHERE password <> '!guest';
            END IF;
        END
        $do$;

        -- One live verification code per address.
        --
        -- The code is stored hashed. A six-digit code is guessable in a
        -- million tries, so what protects it is the attempt counter and the
        -- expiry, not its length — but a database that spills must not hand
        -- out working codes on top of everything else.
        --
        -- The counters live here rather than in memory because the server
        -- restarts on every deploy, and a rate limit that forgets itself on
        -- deploy is not a rate limit.
        CREATE TABLE IF NOT EXISTS email_codes (
            email TEXT PRIMARY KEY,
            code_hash TEXT NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            sent_count INTEGER NOT NULL DEFAULT 1,
            last_sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            window_started_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        -- Addresses that have proved they can receive mail.
        --
        -- Kept so a returning customer verifies once and never again, which
        -- is the whole reason this is tolerable at checkout. It is a
        -- deliverability record, not an authentication one: it says mail sent
        -- here arrives, and nothing about who is typing it. Guest sessions
        -- stay scoped to the session that created them for exactly that
        -- reason — see signToken.
        --
        -- Not seeded from past orders on purpose. The address that caused all
        -- this sits on a paid order, so seeding from paid orders would
        -- whitelist precisely the one that never worked.
        CREATE TABLE IF NOT EXISTS verified_emails (
            email TEXT PRIMARY KEY,
            verified_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        -- Return and exchange requests.
        --
        -- order_id is nullable on purpose. The form is filled in by order
        -- number and email without signing in, and a request is worth keeping
        -- even if it cannot be matched to a row — someone typing their order
        -- number wrong is a customer to help, not an error to discard.
        CREATE TABLE IF NOT EXISTS returns (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            order_id INTEGER REFERENCES orders(id),
            shopify_order_number BIGINT,
            email TEXT NOT NULL,
            full_name TEXT,
            phone TEXT,
            -- One row per item: a shopper returning one of three things is the
            -- normal case, so the request is per item rather than per order.
            variant_id TEXT,
            product_title TEXT,
            reasons TEXT,            -- JSON array, from a fixed list
            details TEXT,
            resolution TEXT,         -- refund | exchange_size | exchange_product
            comments TEXT,
            media TEXT,              -- JSON array of uploaded photo/video URLs
            declaration BOOLEAN NOT NULL DEFAULT false,
            status TEXT NOT NULL DEFAULT 'requested',
            admin_note TEXT,
            created_at TIMESTAMPTZ DEFAULT now(),
            updated_at TIMESTAMPTZ DEFAULT now()
        );

        -- Which size they want back, for an exchange. The form asks only when
        -- the shopper picks an exchange, so it is null on a refund.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS exchange_size TEXT;
        -- The replacement order raised in Shopify, once one exists.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS replacement_order_number BIGINT;

        -- Getting the item back is the step the system could not see. A return
        -- sat at 'approved' from the moment it was waved through until it was
        -- refunded, whether the parcel was in transit, on a shelf, or still in
        -- the customer's flat — and the refund button was live the whole time.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_carrier TEXT;
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_awb TEXT;
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ;

        -- Claims for the two operations that call an external API and then
        -- write the result. Status used to carry these as 'refunding' and
        -- 'exchanging', which meant a deploy or a timeout between the claim
        -- and the final update stranded the row forever: no transition
        -- accepted either value and nothing swept them. Holding the claim in
        -- its own column lets the status stay honest and lets a stale claim
        -- be released by age.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS refund_claimed_at TIMESTAMPTZ;
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS exchange_claimed_at TIMESTAMPTZ;
        -- What the replacement was, e.g. "Linen Shirt — M / Black", so an
        -- exchanged card says what went out rather than only its order number.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS exchange_sent TEXT;

        -- What Razorpay called the refund. It was returned to the browser and
        -- then discarded, so reconciling a disputed refund meant going
        -- through Razorpay's dashboard by hand.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS refund_id TEXT;
        -- And for how much. Without it there is no way to know what remains
        -- refundable on an order, so the amount could only be compared against
        -- the whole capture — which refused outright whenever a line was worth
        -- more than was taken, as on a one-rupee test order.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS refund_amount_paise BIGINT;

        -- Set when the piece comes back and is sent on again because it
        -- failed inspection — worn, no tags, or not the item claimed.
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS inspection_note TEXT;

        -- Whether the piece went back into Shopify's inventory. Null means
        -- nobody has decided yet; false is a deliberate "do not restock".
        ALTER TABLE returns ADD COLUMN IF NOT EXISTS restocked_at TIMESTAMPTZ;

        CREATE INDEX IF NOT EXISTS idx_returns_status_created
            ON returns (status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_returns_order ON returns (order_id);

        -- One open request per item. A shopper pressing submit twice, or
        -- coming back a day later, must not create two refunds to approve.
        -- One request per item, ever, unless it was turned down. This used to
        -- cover only 'requested' and 'approved', so once a return reached
        -- 'refunded' the same item could be requested again and refunded a
        -- second time — the amount cap is per order line, not per refund
        -- already issued, so on a multi-line order it stayed inside the
        -- captured total and Razorpay would accept it. A rejected request may
        -- be raised again; everything else is settled.
        DROP INDEX IF EXISTS idx_returns_one_open_per_item;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_returns_one_per_item
            ON returns (order_id, variant_id)
            WHERE status <> 'rejected';

        -- One line per copy of the database sent outside Railway.
        CREATE TABLE IF NOT EXISTS backup_runs (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            started_at TIMESTAMPTZ NOT NULL,
            finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            ok BOOLEAN NOT NULL,
            file TEXT,
            bytes INTEGER,
            row_count INTEGER,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_backup_runs_good ON backup_runs (started_at DESC) WHERE ok;

        -- One line per copy of the customers made from Shopify, with what it
        -- found; see services/customer-copy.js.
        CREATE TABLE IF NOT EXISTS customer_copies (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            result JSONB NOT NULL
        );

        -- Stock and orders kept here instead of in Shopify; see
        -- services/stock.js. No row, or own_stock false, means Shopify.
        -- last_order_number is set the first time it is switched on, and
        -- from then on every order takes its number from here.
        CREATE TABLE IF NOT EXISTS shop_mode (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            own_stock BOOLEAN NOT NULL,
            last_order_number BIGINT NOT NULL,
            changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        -- Pieces set aside while someone pays.
        CREATE TABLE IF NOT EXISTS stock_holds (
            order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
            variant_id INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL,
            quantity INTEGER NOT NULL CHECK (quantity > 0),
            expires_at TIMESTAMPTZ NOT NULL,
            PRIMARY KEY (order_id, variant_id)
        );
        CREATE INDEX IF NOT EXISTS idx_stock_holds_variant ON stock_holds (variant_id);
        CREATE INDEX IF NOT EXISTS idx_stock_holds_user ON stock_holds (user_id);
        -- Every change to a stock number, and why.
        CREATE TABLE IF NOT EXISTS stock_moves (
            id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            variant_id INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
            change INTEGER NOT NULL,
            stock_after INTEGER NOT NULL,
            reason TEXT NOT NULL,
            order_id INTEGER REFERENCES orders(id),
            return_id INTEGER REFERENCES returns(id),
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_stock_moves_variant ON stock_moves (variant_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_stock_moves_order ON stock_moves (order_id) WHERE order_id IS NOT NULL;
        -- [stock, price, old price] as Shopify last had them from us, so a
        -- change somebody makes over there can be told apart from ours.
        ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS shopify_seen JSONB;

        -- The parcel. Shopify is only asked about an order with no shipped_at.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMPTZ;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_company TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_number TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_url TEXT;
        -- 'YYYY-MM-DD', chosen when it was sent. Text, so no time zone can move it.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_delivery TEXT;
        -- Paid for after its hold ran out, and sold by then: what is missing.
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_short TEXT;
    `);
}
