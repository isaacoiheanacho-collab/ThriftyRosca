# Thrifty ROSCA

The Thrifty ROSCA platform is operated by Thrifty Rosca CLG.

## Project boundary

The programme is administered by Thrifty. Applicants are assessed by Thrifty and do not become members merely by submitting an interest application. Membership begins only after Thrifty has approved the application, the applicant has selected a category, required documents have been accepted and signed, and Thrifty has verified acceptance and confirmed membership.

## Technology

- Public website: HTML, CSS and browser JavaScript
- Backend: Node.js, Express and TypeScript
- Database: PostgreSQL (schema and migrations to be designed before collecting real applications)

## Repository layout

- `frontend/public` — public-facing website
- `backend` — API service
- `database/migrations` — database migration notes and, later, versioned SQL
- `docs` — programme boundaries, roadmap and implementation decisions

## Local development

Requirements: Node.js 20 or later and Yarn or npm.

```bash
cd backend
npm install
cp .env.example .env
npm run dev
```

The initial API exposes `GET /api/health` and serves the public website. The interest form is intentionally a non-submitting prototype until the privacy notice, lawful basis, data model, security controls and application workflow have been approved.

## Important launch restrictions

Do not publish unapproved category prices, contribution schedules, returns, allocation promises, guarantees, legal claims or regulatory statements. Illustrative figures discussed during planning are not approved programme terms. Obtain specialist UK legal and regulatory review before accepting applications or funds.

Never store signed agreements or identity documents in the public web directory. Private documents require controlled storage, least-privilege access, audit logging and a documented retention policy.


## Property cohort calculator and slot registration

The public calculator uses the agreed category principal amounts (£200,000, £300,000 and £450,000), 20% base deposit, 80% monthly contribution allocation over 100 months, and the selected TVC spread. The selected slot changes both the member's deposit and monthly contribution using the linear TVC weighting from +spread at slot 1 to -spread at slot 100.

The public site calls:
- `GET /api/slots?category=tier1|tier2|tier3` for the 100 positions and their live availability.
- `POST /api/registrations` to submit a free registration and slot request.

### Backend deployment requirements

1. Deploy the `backend` Node service separately from the static Vercel website, or configure a same-origin proxy to it.
2. Set `DATABASE_URL` to the dedicated PostgreSQL database for this project. Do not reuse the ROSCA database.
3. Set `CORS_ORIGIN` to the exact public website origin (for example, `https://thrifty-property-funding.vercel.app`).
4. Install backend dependencies and run the SQL migration in `database/migrations/001_property_cohort_registrations.sql`.
5. Set `window.THRIFTY_API_BASE_URL` before the website script runs to the deployed API origin when the API is hosted on a different domain. Leave it empty only when the API is available at the website's same origin.
6. Confirm `GET /api/health`, `GET /api/slots?category=tier2`, and a test registration in a non-production database before opening registration publicly.

If the API or database is not configured, the calculator remains usable for estimates, but the slot selector explicitly reports that availability is unverified and registration is not accepted. A slot request saved by the API has status `pending_review`; it blocks another applicant from selecting that position, but it is not confirmed membership or a final allocation.

### Important deployment and launch limitation

The frontend and API are separate deployments unless a proxy is configured. Vercel's static deployment does not automatically run the Express service. Configure the API URL and CORS origin in the actual hosting environments. Do not collect real applicant information until the privacy notice, retention policy, access controls, rate limiting/abuse protection, and operational review process are in place.


## Website AI assistant (Gemini on Vercel)

The public website and AI assistant are deployed together on Vercel:
- Static website assets are in `frontend/public`.
- Vercel Serverless Function: `frontend/api/chat.js` (`POST /api/chat`).
- The browser calls the relative same-origin path `/api/chat`; no separate Express API, CORS configuration or API base URL is required.
- Set `GEMINI_API_KEY` in the Vercel project Environment Variables for Production (and Preview/Development if needed). Never put the key in browser JavaScript. The function defaults to `gemini-3.5-flash-lite`; `GEMINI_MODEL` can override it.
- Optional `PUBLIC_SITE_URL` can identify the public website origin used by the function to retrieve the published home page, Member Charter, Risk Disclosure, Cohort Bylaws, AML & KYC Policy, Privacy Policy and Terms of Service as its live knowledge source. If unset, the function uses Vercel's deployment URL/production URL, then the site's known Vercel domain.
- The follow-up form opens a pre-filled email draft; it does not claim to submit a request automatically. The visitor must add the organisation's official recipient address and send it.

### Vercel project settings

Set **Root Directory** to `frontend` (not `frontend/public`). Keep the Framework Preset as **Other** for this static HTML project. The `public` folder contains the static website, while the sibling `api` folder contains Vercel Functions. Do not set the Root Directory to `frontend/public`, because that would place `frontend/api` outside the deployment root and Vercel would not discover the function.

Leave the Build Command empty when no build is needed. The static website files are in `public`; do not move the function into that folder.
