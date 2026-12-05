# HERinONE veröffentlichen

Aufbau: ein Cloudflare Worker liefert die Seite aus public/ aus und bedient /api/*. Beiträge und Bilder liegen in einer D1-Datenbank (SQLite). Es gibt keinen Server, den du pflegen musst, und der Free-Plan reicht. Eine Kreditkarte braucht es dafür nicht.

## Einmalig einrichten

1. GitHub: neues Repository anlegen, auf **private** stellen. Diesen Ordner (site) dort hineinpushen. Vorher lokal `git config user.name "HERinONE"` und `git config user.email "DEINE-ID+DEIN-NAME@users.noreply.github.com"` setzen (die noreply-Adresse findest du in den GitHub-Mail-Einstellungen), damit in den Commits keine echte Adresse steht. Co-Author-Zeilen von Claude kannst du aus den Commit-Nachrichten weglassen.

2. Cloudflare-Konto anlegen (kostenlos). Dann im Ordner site:
   `npm install`
   `npx wrangler login`
   `npx wrangler d1 create herinone`
   Die ausgegebene `database_id` in wrangler.jsonc statt HIER-DIE-ID-EINTRAGEN einsetzen und committen.

3. Im Cloudflare-Dashboard: Workers & Pages, Create, Import a repository, das GitHub-Repo wählen. Build command leer lassen, Deploy command `npx wrangler deploy`. Ab jetzt deployt jeder Push auf main automatisch.

4. Admin-Passwort setzen: `openssl rand -hex 32` erzeugt ein langes Token. Im Dashboard beim Worker unter Settings, Variables and Secrets, einen **Secret** namens `ADMIN_TOKEN` mit diesem Wert anlegen (oder `npx wrangler secret put ADMIN_TOKEN`). Das Token gehört in deinen Passwortmanager und nirgends ins Repo. Danach einmal neu deployen.

5. Die Seite läuft jetzt unter herinone.DEIN-NAME.workers.dev. Unter /admin loggst du dich mit dem Token ein.

## Domain herinone.de

1. Domain bei einem Registrar kaufen (IONOS geht). Meines Wissens verkauft Cloudflare keine .de-Domains, also dort kaufen und nur die Nameserver umziehen. Bei privaten Inhabern blendet DENIC die Kontaktdaten in der Whois-Abfrage aus.
2. In Cloudflare die Domain hinzufügen (Free-Plan). Cloudflare nennt dir zwei Nameserver. Bei IONOS die Nameserver der Domain auf diese beiden umstellen. Das dauert bis zu ein paar Stunden.
3. In wrangler.jsonc den auskommentierten routes-Block aktivieren (Komma vor "routes" beachten), committen, pushen.

## Mail bescheinigungen@herinone.de

Cloudflare, Domain, Email, Email Routing aktivieren. Eine Custom address `bescheinigungen` anlegen und an dein echtes Postfach weiterleiten, die Bestätigungsmail klicken. Die nötigen MX-Einträge setzt Cloudflare selbst, weil die Nameserver dort liegen. Antworten kannst du darüber nicht mit dieser Adresse, nur empfangen.

## Beiträge verwalten

Unter /admin: neue Bescheinigung mit Titel, Datum, Text (Markdown) und Bild anlegen. Einreichungen von Besuchern landen dort in der Warteschlange und sind erst öffentlich, wenn du auf Freigeben klickst. Verstecken nimmt sie wieder offline, Löschen entfernt sie samt Bild.

Darunter stehen die Rezensionen der Hochschule (0 bis 5 Sterne, Überschrift, Text, Absender ist ein automatisch vergebener Schriftart-Name). Sie landen wie Einreichungen in der Warteschlange und erscheinen erst nach Freigeben. Die Tabelle `reviews` legt der Worker beim ersten Aufruf selbst an, eine Migration ist nicht nötig. Limit: 20 Rezensionen pro Stunde und 100 offene in der Warteschlange.

## Lokal testen

`npm install`, dann `cp .dev.vars.example .dev.vars` und `npx wrangler dev`. Die Seite läuft auf http://127.0.0.1:8787, Admin-Token steht in .dev.vars. Der lokale Zustand liegt in .wrangler und ist unabhängig vom echten Cloudflare. .dev.vars und .wrangler stehen in der .gitignore.

## Was du wissen solltest

Anonym heißt hier: die App speichert weder IP noch User-Agent, und Bilder werden im Browser von EXIF-Daten befreit. Cloudflare selbst sieht beim Ausliefern aber IP-Adressen und führt eigene Logs. Schreib das nicht als "wir sehen nichts", sondern "wir speichern nichts".

Das Rate Limit ist global: höchstens 10 Einreichungen pro Stunde und 50 offene in der Warteschlange. Das schützt vor Müll, aber jemand kann es mit Absicht füllen und echte Einreichungen blockieren. Bei Bedarf Einreichungen im Admin löschen.

Einreichungen sind fremde Inhalte auf deiner Domain. Du musst sie vor dem Freigeben ansehen, und als Betreiber bist du für das Veröffentlichte verantwortlich. Eine öffentliche Seite braucht außerdem ein Impressum mit deinem Namen und einer Anschrift, auch bei einem Gag. Dass die Seite HfG-Logo und den Namen HISinOne parodiert, ist rechtlich eine Grauzone. Frag im Zweifel kurz bei der HfG nach, bevor du es breit teilst.
