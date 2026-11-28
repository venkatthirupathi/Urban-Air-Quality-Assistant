# Urban Air Quality Assistant

GenAI assistant that helps families navigate winter smog with location-based, low-emission routines and indoor air tips.

## Run locally

1. Use Node.js 24 and run `npm ci`.
2. Run `npm start` and open `http://localhost:3000`.
3. Enter a city such as Delhi to load live air quality and generate a plan.

Live readings require an internet connection. The app uses built-in guidance if AI is unavailable. For AI features outside Netlify, you can optionally copy `.env.example` to `.env`, set `ANTHROPIC_API_KEY`, and run `node --env-file=.env server.js` instead.

## Deploy on Netlify

Deploy this repository using its checked-in `netlify.toml`. No frontend build command is needed. Netlify publishes `public` at the site root and runs the Express API under `/api/*` using Netlify Server. AI plans and follow-up chat use Netlify AI Gateway without a separately configured provider key.

To preview the Netlify routing locally, use Netlify CLI 27.17.0 or newer and run `netlify dev --port 8889` from the project root.
