# PixelVault production deployment (systemd + nginx + TLS).
#
# Assumes Ubuntu/Debian, a domain already pointed at the box, and the app at
# /opt/pixelvault. Replace pixelvault.example.com before using.
#
#   sudo mkdir -p /etc/pixelvault && sudo cp deploy/pixelvault.env /etc/pixelvault/env
#   sudo nano /etc/pixelvault/env            # fill in secrets
#   sudo cp deploy/pixelvault.service /etc/systemd/system/
#   sudo cp deploy/nginx.conf /etc/nginx/sites-available/pixelvault
#   sudo ln -s /etc/nginx/sites-available/pixelvault /etc/nginx/sites-enabled/
#   sudo nginx -t && sudo systemctl reload nginx
#   sudo systemctl enable --now pixelvault

[Unit]
Description=PixelVault store API
Documentation=file:/opt/pixelvault/README.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pixelvault
Group=pixelvault
WorkingDirectory=/opt/pixelvault

# Secrets live here, not in the unit file, and are 0600 root:pixelvault.
EnvironmentFile=/etc/pixelvault/env
Environment=NODE_ENV=production
Environment=PORT=8787
Environment=DATA_DIR=/opt/pixelvault/data

# tsx runs the TypeScript server directly, so there is no build step for the API.
ExecStart=/usr/bin/node --import tsx server/index.ts

Restart=always
RestartSec=5
# Give up if it crash-loops, rather than filling the disk with logs.
StartLimitBurst=5
StartLimitIntervalSec=60

# --- Hardening -------------------------------------------------------------
# The process only ever needs to read its own code and write the database.
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
ReadWritePaths=/opt/pixelvault/data
RestrictSUIDSGID=true
RestrictRealtime=true
RestrictNamespaces=true
LockPersonality=true
MemoryDenyWriteExecute=false
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM

# stdout/stderr go to the journal; `journalctl -u pixelvault -f` to watch.
StandardOutput=journal
StandardError=journal
SyslogIdentifier=pixelvault

[Install]
WantedBy=multi-user.target
