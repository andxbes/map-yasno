
Без рута ставится termux  + termux:boot +  termux:API

Далее в termux 
``` bash
pkg update && pkg upgrade
pkg i termux-api 
pkg install openssh
passwd # задаем паролль для ssh 
mkdir -p ~/.termux/boot/
nano ~/.termux/boot/start-sshd
```
## пишем автолоадер для ssh 
``` bash
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
sshd
```
Делаем запускаемым 
`chmod +x ~/.termux/boot/start-sshd`

https://wiki.termux.com/wiki/Termux:Boot 

и затем мы можем спокойно работать с консоли с пк с приставкой , юзера нет 
`ssh -p 8022  192.168.1.61`

## Run in termux 

``` bash

pkg update && pkg upgrade 
pkg install proot-distro
proot-distro install ubuntu
proot-distro login ubuntu
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash
exit
proot-distro login ubuntu
apt update 
apt install libatomic1
apt install libstdc++6 
nvm install 22

git clone https://github.com/andxbes/map-yasno.git
cd map-yasno

cp .env.example .env.local   # ADMIN_PASSWORD, SQLITE_PATH, APP_TZ, …
nano .env.local
```

### ARM32 / proot: не став `tsx` і не билд на приставці

Раніше `tsx`→**esbuild** на 32-bit ARM під proot давав **SIGSEGV**. `tsx` прибрано: CLI через `node --experimental-strip-types` + alias-loader. На приставці все одно **не билдь** Next (SWC/native).

**Билд на ПК (x64/arm64), на приставку — тільки прод:**

```bash
# === на ПК ===
npm ci
npm run build
# скопіюй на приставку: .next/  package.json  package-lock.json  ecosystem.config.cjs  next.config.js
# public/  app/  components/  lib/  scripts/  config/  data/  .env.local
# (або rsync усього репо ПІСЛЯ build, без node_modules)

# === на приставці (ubuntu proot) ===
cd ~/map-yasno
rm -rf node_modules
npm install --omit=dev
# better-sqlite3@12.6.2 (як situation-in-the-city). Prebuild linux-arm немає — node-gyp:
apt install -y build-essential python3 libstdc++6 libatomic1
npm_config_build_from_source=true npm rebuild better-sqlite3
ls -la node_modules/better-sqlite3/build/Release/better_sqlite3.node
node -e "require('better-sqlite3'); console.log('ok')"
npm run start:prod:fg
```


Dump / `map:build` / `npm run build` — на ПК; на бокс — готові `data/` + `.next`.

`nano ~/.termux/boot/start-sshd` 


``` bash
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
sshd

proot-distro login ubuntu -- bash -c "
    export NVM_DIR=\"\$HOME/.nvm\"; # Убедитесь, что NVM_DIR установлен
    [ -s \"\$NVM_DIR/nvm.sh\" ] && \\. \"\$NVM_DIR/nvm.sh\"; # Загружаем nvm
    [ -s \"\$NVM_DIR/bash_completion\" ] && \\. \"\$NVM_DIR/bash_completion\"; # Загружаем автодополнение для bash, если нужно
    nvm use --lts; # Активируем LTS-версию Node.js

    cd ~/map-yasno && \
        git checkout -- next-env.d.ts 2>/dev/null; \
        while ! git pull; do \
            echo 'git pull failed, retrying in 30 seconds...'; \
            sleep 30; \
        done && \
        echo 'git pull successful, continuing...' && \
        npm install --omit=dev && \
        npm run start:prod:fg;
"
# На ARM32: .next і data/ підкладай з ПК (див. вище). Не npm run build / map:refresh на боксі.
```




## Завантажити лог зі зміною групп 
### список
`ssh -p 8022 192.168.1.61 'proot-distro login ubuntu -- bash -lc "ls -lt ~/map-yasno/data/group-drift-*.csv"'`

### скачати останній
`ssh -p 8022 192.168.1.61 'proot-distro login ubuntu -- bash -lc "ls -t ~/map-yasno/data/group-drift-*.csv | head -1 | xargs cat"' > group-drift.csv`

### У завантаження 
`ssh -p 8022 192.168.1.61 'proot-distro login ubuntu -- bash -lc "ls -t ~/map-yasno/data/group-drift-*.csv | head -1 | xargs cat"' > ~/Downloads/group-drift.csv`

### VS Code / Cursor
**Terminal → Run Task…** → `Download group-drift CSV from Termux` → файл у репо: `data/group-drift-latest.csv`.  
Також є `List group-drift CSV on Termux`. Host/port спитає (дефолт `192.168.1.61` / `8022`).
