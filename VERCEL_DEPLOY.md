# Where CTP Core is hosted (updated 14 Dec 2026)

Live app: https://app.chinatruckparts.co.za
Vercel project `ctpcore` on the Pro team `ianiboyai1` (Root Directory = app).
A merge to `main` deploys production automatically through the GitHub
integration, even though the root vercel.json says `deploymentEnabled: false`.

Manual deploy, if ever needed, from the REPO ROOT:

    npx vercel deploy --prod --scope ianiboyai1

Old addresses: https://ctpcore.vercel.app (the retired Hobby project `ctp-core`,
account ian-33be3d61) and https://ctpcore-eight.vercel.app (the Pro project's own
default URL) send everyone to app.chinatruckparts.co.za. The script that does this
is in app/index.html. Keep the Hobby project until staff have all moved over,
but disconnect it from Git so it stops building.

The root .vercelignore uploads only app/ (not Quotes/ or the cost workbooks).
