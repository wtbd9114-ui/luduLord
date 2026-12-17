# LuduLord (web version with backend)

Ludo game with player accounts, unique UID, referral offer, bKash/Nagad coin shop (manual TrxID approval) and an admin panel.
Dice and prizes are decided on the server. No dependencies: only Node.js 18+.

## Run on your computer
    node server.js
Open http://localhost:3000  (admin login: `admin` / `admin123`, change it right away).

## Put it online (pick one)
**Render.com (easy):** push this folder to GitHub, New > Web Service, Build command: (empty), Start command: `node server.js`.
Add a *Disk* mounted at `/data` and set env `DATA_DIR=/data`, or players/coins vanish on every restart.
Set env `ADMIN_PASSWORD=your-strong-password`.

**VPS (DigitalOcean etc.):** `node server.js` behind nginx + HTTPS, run with `pm2 start server.js`. Keep the `data/` folder and back it up.

## Settings
Admin > Game Control: entry fee, prize multiplier, welcome offer, referral reward, daily bonus, bKash/Nagad numbers, coin packages.
Env vars: `PORT`, `DATA_DIR`, `ADMIN_PASSWORD`.

## Notes
- Always use HTTPS in production (login cookies are marked Secure behind an HTTPS proxy).
- Players can request manual coin withdrawals through bKash/Nagad. Admin must send the payout and mark the request paid; rejecting a request refunds the held coins. Configure the minimum and coin-to-taka rate in Admin > Game Control.
- Payments are checked by the admin by hand against the bKash/Nagad app.
- Data is stored in `data/db.json`. Back it up regularly.
