This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

## Zerodha Kite Connect (local development)

1. In the Kite Connect Developer Portal, register `http://localhost:3000/api/zerodha/callback` as the app's redirect URL.
2. Set `ZERODHA_API_KEY` and `ZERODHA_API_SECRET` in `.env`. Keep the secret private.
3. Run `npm run dev`, then select **Connect Zerodha** on the home page and complete Kite's login.
4. The callback exchanges the temporary request token, verifies the session with Kite, and stores the access token in the ignored `.zerodha-session.json` file. `GET /api/zerodha/status` checks whether that session is still valid.

Kite access tokens expire daily, so you must complete Kite login again after expiry. This file-based storage is for local development only; production deployments need private persistent storage such as a database or secret manager. Never expose the API secret or access token to browser code.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
