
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

npm i 
cp .env.example .env.local   # ADMIN_PASSWORD, SQLITE_PATH, DTEK_COOKIE, …
nano .env.local
npm run db:import            # якщо ще немає SQLite
npm run map:build
npm run build
# npm start &!
```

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
        while ! git pull; do \
            echo 'git pull failed, retrying in 30 seconds...'; \
            sleep 30; \
        done && \
        echo 'git pull successful, continuing...' && \
        npm i && \
        npm run map:refresh && \
        npm run build && \
        npm start;
"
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
