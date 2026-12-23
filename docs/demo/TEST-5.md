# TEST-5 (#23) · Przetwarzanie zadań w Kubernetes

Pełna demonstracja obejmuje Minikube, OpenBao, monitoring i test obciążeniowy. Do szybkiego sprawdzenia API wystarczy Docker Compose. Oba warianty mają osobne bazy i kolejki.

**Przepływ zadania** — API w Node.js i TypeScript zapisuje w PostgreSQL rekord `pending`, publikuje wiadomość w RabbitMQ i zwraca UUID. Jeden z workerów pobiera wiadomość z kolejki `jobs`, oblicza wynik, zapisuje go w bazie i potwierdza odbiór. Klient odczytuje wynik przez API.

## 1. Wymagania i przygotowanie

Polecenia wykonuj w Bash w katalogu głównym repozytorium. T1 to główny terminal. T2–T4 służą do niezależnych połączeń `port-forward`.

Polecenia wdrożeniowe wykonuj pojedynczo. Po błędzie przerwij dany etap.

| Zastosowanie     | Wymagania                                          |
| ---------------- | -------------------------------------------------- |
| Oba warianty     | Git, curl, jq, lokalny Docker z Compose (`--wait`) |
| Skrypty projektu | Node.js ≥24.8.0, pnpm ≥12.21.0                     |
| Klaster          | Minikube, kubectl, Terraform ≥1.9, Helm            |
| Skrypty OpenBao  | OpenSSL, Python 3, flock                           |

**Zasoby Minikube** — 2 CPU, 6144 MB RAM i trzy wolumeny po 1 GiB.
Zarezerwuj też miejsce na obrazy i kompilację.

Na Windows użyj [WSL2 z integracją Docker Desktop](https://docs.docker.com/desktop/features/wsl/).

Test k6 wymaga [sieci hosta](https://docs.docker.com/engine/network/drivers/host/). W Docker Desktop włącz ją przed uruchomieniem klastra. Narzędzia kubectl i Docker muszą korzystać z tego samego lokalnego środowiska sieciowego.

Jeśli repozytorium jest już sklonowane, pomiń pierwszy blok.

```bash
git clone https://github.com/CzarekWl/Wirtualizacja_i_konteneryzacja.git
cd Wirtualizacja_i_konteneryzacja
```

```bash
git rev-parse --short HEAD
docker info >/dev/null && echo OK
set +x
test -e .env || (umask 077 && cp .env.example .env)
chmod 600 .env
git check-ignore .env
```

Zanotuj identyfikator wersji kodu. Docker powinien zwrócić `OK`, a Git wskazać `.env` jako plik ignorowany.

**Konfiguracja ręczna** — uzupełnij prywatnie [plik `.env`](../../README.md#setup).

- PostgreSQL — `POSTGRES_USER`, `POSTGRES_DB` i `POSTGRES_PASSWORD`. Zachowaj `DATABASE_URL` z szablonu.
- RabbitMQ — `RABBITMQ_USER` i `RABBITMQ_PASSWORD`.

Użyj różnych losowych haseł bezpiecznych w adresach URL, bez spacji i `#`. Nie nadpisuj danych istniejącej instalacji.

**Sprawdzenie konfiguracji** — nie wyświetlaj pełnej konfiguracji Compose, ponieważ zawiera hasła.

```bash
docker compose config --quiet
docker compose config --services
```

Pierwsze polecenie powinno zakończyć się bez komunikatu, drugie wymienić `api`, `worker`, `postgres` i `rabbitmq`.

## 2. Opcjonalny szybki start w Docker Compose

Dla pełnej demonstracji przejdź bezpośrednio do rozdziału 3. Wariant Compose czyta `.env` i uruchamia wszystkie usługi bez OpenBao i bez `pnpm dev`.

```bash
docker compose up -d --build --wait
docker compose ps
API_URL=http://127.0.0.1:3000
```

Oczekuj trzech usług `healthy` (PostgreSQL, RabbitMQ, API) oraz trzech działających workerów. Przy pierwszym starcie pustego wolumenu PostgreSQL wykonuje migracje z `db/migrations`.

**Wykonaj teraz rozdział 4 w T1**, a następnie sprawdź log workera, liczbę konsumentów kolejki `jobs` i stany zadań w bazie.

```bash
docker compose logs --no-color --tail=100 worker | grep -F "Completed job $id"
docker compose exec -T rabbitmq rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
docker compose exec -T postgres sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT status, count(*) FROM jobs GROUP BY status;"'
```

Oczekiwane wyniki opisano w rozdziale 5. Do [panelu RabbitMQ](http://127.0.0.1:15672) zaloguj się danymi brokera z `.env`.

- **Zatrzymanie** — po opróżnieniu kolejki wykonaj `docker compose stop`.
- **Ponowny start** — wykonaj `docker compose start` i ustaw w T1 `API_URL=http://127.0.0.1:3000`.

**Nie używaj `down -v`**, jeśli chcesz zachować dane.

## 3. Kubernetes i OpenBao

Terraform zarządza dwoma niezależnymi wdrożeniami Helm. Najpierw uruchom OpenBao (`terraform/openbao`), następnie Jobs z monitoringiem (`terraform`). Używaj dedykowanego profilu `jobs` i domyślnych zmiennych projektu.

```bash
node -v
pnpm -v
command -v minikube kubectl terraform helm openssl python3 flock
pnpm install --frozen-lockfile
minikube profile list
if test -e ~/.openbao/jobs/init.json; then echo 'Znaleziono lokalny plik inicjalizacji'; fi
```

Brak profili jest spodziewany przy pierwszym uruchomieniu. Wybierz **3.1 dla nowej instalacji** lub **3.2 dla istniejącej**.

Przy niespójności profilu, lokalnych plików lub stanu Terraform przerwij i sprawdź [procedurę odzyskiwania](../openbao/README.md#operations). Sam brak lokalnego pliku nie oznacza nowej instalacji.

### 3.1. Wyłącznie pierwsza instalacja

Utwórz klaster i przestrzeń nazw, wygeneruj certyfikaty TLS, a następnie zainstaluj serwer OpenBao i Agent Injector. Przy każdym `apply` wpisz `yes` tylko wtedy, gdy plan odpowiada nowej instalacji.

```bash
minikube start -p jobs --driver=docker --cpus=2 --memory=6144
kubectl --context jobs get nodes
terraform -chdir=terraform/openbao init
terraform -chdir=terraform/openbao apply -target=kubernetes_namespace_v1.openbao -var="kube_context=jobs"
pnpm openbao:tls
terraform -chdir=terraform/openbao apply -var="kube_context=jobs"
kubectl --context jobs -n openbao wait --for=jsonpath='{.status.phase}'=Running pod/openbao-0 --timeout=180s
kubectl --context jobs -n openbao exec openbao-0 -- bao status -format=json | jq '{initialized,sealed}'
```

Węzeł powinien mieć stan `Ready`. Nowy pod `openbao-0` może już działać (`Running`), zanim osiągnie gotowość (`Ready`). W stanie `sealed` polecenie `bao status` zwraca kod 2.

Jeśli pod jeszcze nie istnieje, sprawdź zasoby, a następnie ponów tylko oczekiwanie i odczyt stanu.

```bash
kubectl --context jobs -n openbao get pods,pvc
```

**Inicjalizację wykonaj dokładnie raz**, wyłącznie na nowym serwerze po potwierdzeniu `initialized: false` i `sealed: true`. Nie inicjalizuj ponownie istniejącej instalacji, również po błędzie zapisu pliku.

```bash
pnpm openbao:init && test -s ~/.openbao/jobs/init.json && echo OK
```

Po `OK` zabezpiecz poza repozytorium kopię `~/.openbao/jobs/init.json` (0600). Plik zawiera udziały Shamira i token administracyjny.

Nie wyświetlaj jego zawartości ani plików dostarczonych aplikacji. Zobacz [zasady bezpieczeństwa](../openbao/README.md#security-notes).

```bash
pnpm openbao:unseal
kubectl --context jobs -n openbao wait --for=condition=Ready pod --all --timeout=180s
pnpm openbao:configure
pnpm openbao:secrets
```

Po odpieczętowaniu skrypty konfigurują Kubernetes Auth, role, polityki i KV v2, następnie zapisują dane z `.env` w `secret/jobs/postgres` i `secret/jobs/rabbitmq`.

Oczekuj potwierdzeń zapisu bez wartości. Przejdź do **3.3**.

### 3.2. Kolejne uruchomienia i stan sealed

Przy działającym klastrze pomiń pierwsze polecenie. Po restarcie klastra lub poda OpenBao magazyn wymaga ręcznego odpieczętowania.

```bash
minikube start -p jobs --driver=docker --cpus=2 --memory=6144
kubectl --context jobs -n openbao wait --for=jsonpath='{.status.phase}'=Running pod/openbao-0 --timeout=180s
kubectl --context jobs -n openbao exec openbao-0 -- bao status -format=json | jq '{initialized,sealed}'
```

- `initialized: true` i `sealed: true` — wykonaj oba polecenia poniżej.
- `initialized: true` i `sealed: false` — pomiń `pnpm openbao:unseal`.
- Nieoczekiwane `initialized: false` lub brak pasującego pliku inicjalizacji — przerwij i sprawdź profil oraz PVC `data-openbao-0` zgodnie z [instrukcją OpenBao](../openbao/README.md#troubleshooting).

```bash
pnpm openbao:unseal
kubectl --context jobs -n openbao wait --for=condition=Ready pod --all --timeout=180s
```

### 3.3. Wdrożenie Jobs i dostęp do API

**T1** — przy pierwszej instalacji lub aktualizacji uruchom wdrożenie. Po zwykłym wznowieniu możesz pominąć ten krok, jeśli zasoby z rozdziału 5 są już gotowe.

```bash
pnpm k8s:up
```

Skrypt sprawdza stan OpenBao i metadane aktualnych wersji obu wpisów KV. Po `OpenBao preflight passed` buduje obrazy, stosuje konfigurację Terraform i wymienia pody API oraz workerów. Poczekaj na `Stack is ready`.

Jeśli przy pierwszej instalacji brakuje wpisów, sprawdź `.env` oraz wynik `pnpm openbao:secrets`. Po rotacji nie wymuszaj zapisu starych danych.

**T2** — pozostaw połączenie otwarte. Po wymianie poda uruchom je ponownie.

```bash
kubectl --context jobs -n jobs port-forward svc/api 8080:3000
```

**T1** — po komunikacie `Forwarding from 127.0.0.1:8080` ustaw adres API.

```bash
API_URL=http://127.0.0.1:8080
```

## 4. Wysłanie i weryfikacja zadania

Wszystkie trzy bloki wykonaj w tej samej sesji T1 z adresem wybranego środowiska. Najpierw sprawdź dostępność API i połączenie z PostgreSQL.

```bash
curl -fsS --max-time 5 "$API_URL/health" | jq .
curl -fsS --max-time 5 "$API_URL/health/ready" | jq .
```

Oba żądania powinny zwrócić `{"status":"ok"}`. Kod HTTP 503 z `/health/ready` wskazuje na niedostępność bazy.

Wyślij `POST /jobs`. Kod HTTP pojawi się na ekranie, a UUID zostanie zapisany w zmiennej `id`.

```bash
id=
reply=$(curl -fsS --max-time 5 -H 'Content-Type: application/json' \
  -d '{"type":"sum","payload":{"numbers":[1,2,3]}}' \
  -w '\n%{http_code}' "$API_URL/jobs") &&
  printf '%s\n' "$reply" &&
  [[ ${reply##*$'\n'} == 202 ]] &&
  id=$(jq -er 'select(.status=="pending") | .id | strings | select(length>0)' <<< "${reply%$'\n'*}")
```

Odpowiedź powinna zawierać `id` i `"status":"pending"`. Kod HTTP 202 potwierdza przyjęcie zadania do realizacji.

Jeśli odpowiedź nie dotarła, sprawdź stan systemu przed ponownym POST, aby uniknąć duplikatu.

Sprawdź stan i wynik zadania przez `GET /jobs/{id}`.

```bash
job=
if [[ -n $id ]]; then
  for i in {1..10}; do
    job=$(curl -fsS --max-time 3 "$API_URL/jobs/$id") || break
    jq '{id,status,result}' <<< "$job"
    jq -e '.status=="pending" or .status=="processing"' <<< "$job" >/dev/null || break
    sleep 1
  done
  jq -e --arg id "$id" '.id==$id and .status=="completed" and .result.sum==6' <<< "$job"
fi
```

- `completed` może pojawić się już przy pierwszym odczycie. Końcowe `true` potwierdza zgodność UUID, stan i wynik `{"sum":6}`.
- Przy `pending` lub `processing` powtórz sam odczyt.
- Przy `failed` sprawdź kolejki i workery.

W wariancie Compose wróć do rozdziału 2.

## 5. Inspekcja klastra i przetwarzania

```bash
minikube status -p jobs
kubectl --context jobs -n openbao exec openbao-0 -- bao status -format=json | jq '{initialized,sealed}'
kubectl --context jobs -n jobs get deploy,sts,pvc,pods
kubectl --context jobs -n monitoring get pods
kubectl --context jobs -n jobs get pods -o custom-columns='POD:.metadata.name,SA:.spec.serviceAccountName,INIT:.spec.initContainers[*].name,EXIT:.status.initContainerStatuses[*].state.terminated.exitCode,APP:.spec.containers[*].name'
```

- Minikube działa, OpenBao zwraca `initialized: true` i `sealed: false`. Pojedynczy węzeł Raft korzysta z trwałego wolumenu i nie zapewnia wysokiej dostępności.
- Zasoby typu Deployment `api` i `worker` mają odpowiednio 1/1 i 3/3 gotowych replik.
- Zasoby typu StatefulSet `postgres` i `rabbitmq` mają po jednej replice i PVC w stanie `Bound`.
- W przestrzeni nazw `monitoring` poczekaj na gotowość usług.
- W ostatniej tabeli sprawdź konta `jobs-api`, `jobs-worker`, `jobs-postgres`, `jobs-rabbitmq` oraz kod zakończenia `0` dla `vault-agent-init`.

Agent używa tokenu ServiceAccount i roli OpenBao, zapisuje pliki w pamięci, po czym kończy pracę. Dane dostępowe aplikacji nie trafiają do zwykłych Kubernetes Secrets.

Sprawdź log workera, kolejki i stany zadań w bazie.

```bash
kubectl --context jobs -n jobs logs -l app=worker -c worker --prefix --tail=100 | grep -F "Completed job $id"
kubectl --context jobs -n jobs exec rabbitmq-0 -- rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
kubectl --context jobs -n jobs exec postgres-0 -- sh -c 'psql -X -U "$(cat "$POSTGRES_USER_FILE")" -d "$(cat "$POSTGRES_DB_FILE")" -c "SELECT status, count(*) FROM jobs GROUP BY status;"'
```

- **Worker** — wpis `Completed job` powinien wskazać wykonawcę i UUID z rozdziału 4.
- **RabbitMQ** — kolejka `jobs` powinna mieć trzech konsumentów. Po wykonaniu zadania obie liczby wiadomości (oczekujących i niepotwierdzonych) mogą wynosić zero.
- **PostgreSQL** — zapytanie powinno wykazać co najmniej jeden rekord `completed`. Liczniki obejmują też wcześniejsze zadania.

## 6. Grafana, Prometheus i k6

**T3** — pozostaw aktywne przekierowanie Grafany. Nie pomijaj `>/dev/null`, ponieważ skrypt wypisuje login i hasło.

```bash
pnpm k8s:grafana >/dev/null
```

**T4** — opcjonalnie uruchom przekierowanie Prometheusa.

```bash
pnpm k8s:monitoring
```

W [Status → Target health](http://127.0.0.1:9090/targets) sprawdź stan `UP` dla API, workerów i RabbitMQ. Grafana pobiera dane wewnątrz klastra niezależnie od T4.

Otwórz [Jobs live](http://127.0.0.1:3001/d/jobs-live/jobs-live). Użyj zapisanej sesji lub zaloguj się prywatnie przed udostępnieniem ekranu.

**Pierwsze logowanie** — wyłącz historię i synchronizację schowka. W T1 użyj poniższego bloku dla X11. W innym środowisku zastąp pierwszą linię odpowiednim poleceniem.

- Wayland — `clipboard=(wl-copy)`
- macOS — `clipboard=(pbcopy)`
- WSL2 — `clipboard=(clip.exe)`

```bash
clipboard=(xclip -selection clipboard)
command -v "${clipboard[0]}"
```

Gdy `command -v` zwróci ścieżkę, wykonuj poniższe linie **pojedynczo**. Nie usuwaj przekierowania do schowka.

1. Po pierwszej linii wklej login do formularza.
2. Po drugiej wklej hasło.
3. Trzecią linią wyczyść schowek.

```bash
kubectl --context jobs -n monitoring get secret kube-prometheus-stack-grafana -o go-template='{{index .data "admin-user" | base64decode}}' | "${clipboard[@]}"
kubectl --context jobs -n monitoring get secret kube-prometheus-stack-grafana -o go-template='{{index .data "admin-password" | base64decode}}' | "${clipboard[@]}"
printf ' ' | "${clipboard[@]}"
```

Wybierz namespace `jobs`, zakres `Last 15 minutes` i odświeżanie `5s`.

W T1 uruchom [test k6](../../loadtest/jobs.js) z aktywnym T2. Test zapisuje rzeczywiste zadania w bazie.

```bash
BASE_URL=http://127.0.0.1:8080 RATE=5 DURATION=30s pnpm k8s:load
```

- `BASE_URL` — adres API bez `/jobs`.
- `RATE` — bazowa liczba żądań na sekundę (1–50). W szczycie ruch wzrasta dwukrotnie.
- `DURATION` — czas całego testu (10–600 s).

Co piąte zadanie to `csv_stats`, pozostałe to `sum`. Jeśli k6 nie łączy się z API, sprawdź sieć hosta Dockera i dostępność API.

```bash
curl -fsS http://127.0.0.1:8080/health
```

**Interpretacja wyników**

- W k6 zanotuj `Load run ID`. Progi to ponad 99% udanych kontroli POST 202, poniżej 1% błędów HTTP, p95 poniżej 1 s i zero `dropped_iterations`.
- Porównaj `API requests / s` z ukończeniami w `Jobs / s`. Okno 20 s wygładza szczyty. `RabbitMQ · jobs queue` może pokazywać zero, gdy kolejka opróżnia się między pomiarami.
- Zestaw `Ready worker pods` z `RabbitMQ · jobs consumers`. Wzrost `Retries / s` lub `Dead-letter queue · jobs.dead` wymaga sprawdzenia błędów przetwarzania.

**Weryfikacja ukończenia** — HTTP 202 nie potwierdza wyniku. W T1 otwórz sesję psql.

```bash
kubectl --context jobs -n jobs exec -it postgres-0 -- sh -c 'psql -X -U "$(cat "$POSTGRES_USER_FILE")" -d "$(cat "$POSTGRES_DB_FILE")"'
```

W psql wykonaj poniższe polecenie i podaj liczbowy identyfikator testu.

```sql
\prompt 'Load run ID: ' run
```

Następnie policz zadania z tego uruchomienia.

```sql
SELECT type, status, count(*)
FROM jobs
WHERE (type = 'sum' AND payload = jsonb_build_object(
  'numbers', jsonb_build_array(:'run'::bigint, :'run'::bigint + 1000)))
OR (type = 'csv_stats' AND payload = jsonb_build_object(
  'csv', format(E'label,value\nk6-%s,10\nb,20\nc,30\n', :'run'::bigint)))
GROUP BY type, status;
```

Po opróżnieniu kolejki oczekuj wyłącznie `completed` dla obu typów. Porównaj sumę liczników z liczbą udanych POST.

Wyjdź przez `\q`. Więcej informacji zawiera [opis weryfikacji dostarczenia](../../README.md#verify-delivery-and-clean-up).

## 7. Testy opcjonalne i zatrzymanie

**[TEST-3](../../README.md#worker-parallelism-test-3)** — uruchom test przy stabilnym wdrożeniu i bez innego ruchu.

```bash
pnpm k8s:parallelism
```

Skrypt przypisuje zadania do podów na podstawie UUID w logach i porównuje przedziały pracy zapisane w PostgreSQL. Oczekuj liczników o sumie 100, `Overlapping jobs` i `PASS`.

**[TEST-4](../../README.md#worker-failure-and-recovery-test-4-39)** — wyłącznie w izolowanym środowisku, za zgodą na usunięcie zajętego poda.

Zatrzymaj ruch i przekierowania. Po pierwszym poleceniu sprawdź gotowość replik, dopiero potem wykonaj drugie.

```bash
TF_VAR_worker_failure_test=true pnpm k8s:up
pnpm k8s:worker-failure
```

Test wymaga zastąpienia poda w ciągu 30 s, co najmniej dwóch prób i poprawnego wyniku CSV. Odzyskanie zadania może potrwać około pięciu minut z powodu dzierżawy w PostgreSQL. RabbitMQ może ponownie dostarczyć wiadomość.

**Po włączeniu TEST-4 zawsze przywróć ustawienia domyślne**, także po błędzie lub Ctrl+C. Wykonaj osobno poniższy blok.

```bash
TF_VAR_worker_failure_test=false pnpm k8s:up &&
  kubectl --context jobs -n jobs rollout status deploy/worker --timeout=120s &&
  kubectl --context jobs -n jobs get deploy worker -o json |
    jq -e 'all(.spec.template.spec.containers[].env[]?; .name != "WORKER_FAILURE_TEST")'
```

Przed dalszą pracą sprawdź, czy wdrożenie się powiodło i czy ostatnie polecenie zwróciło `true`. Ten wynik potwierdza brak zmiennej testowej.

**Zatrzymanie klastra** — poczekaj na opróżnienie kolejki, zakończ aktywne przekierowania przez Ctrl+C w T2–T4 i zatrzymaj profil w T1.

```bash
minikube stop -p jobs
minikube status -p jobs
```

Oczekiwany stan to `Stopped`. Aby wznowić pracę, wykonaj kroki 3.2–3.3 i ponownie otwórz potrzebne przekierowania.

**Uwaga** — `pnpm k8s:down` i `minikube delete -p jobs` usuwają klaster wraz z PVC Raft i sekretami OpenBao.

## Scenariusz prezentacji — 7–8 minut

Plan na **7:30** zakłada działający klaster, zalogowaną Grafanę i aktywne przekierowania.

Przed wystąpieniem wykonaj pełną próbę ze stoperem, zapisz czasy odcinków, sprawdź czytelność wykresów i brak sekretów na ekranie. Przygotuj oznaczone zrzuty z próby na wypadek opóźnień.

| Czas      | Demonstracja                                                                           |
| --------- | -------------------------------------------------------------------------------------- |
| 0:00–0:45 | Przepływ zadania i dwie odpowiedzi `ok` (rozdz. 4)                                     |
| 0:45–1:45 | Minikube, repliki API i workerów, trwałe wolumeny (rozdz. 5)                           |
| 1:45–2:45 | Stan OpenBao, konta usług i kod zakończenia agenta                                     |
| 2:45–4:00 | POST i GET (rozdz. 4), zgodność UUID, `completed` i suma 6                             |
| 4:00–5:00 | Log workera, konsumenci RabbitMQ i zapis wcześniejszego TEST-3                         |
| 5:00–6:30 | Jobs live i 30 s k6 (rozdz. 6). Tempo żądań i ukończeń, długość kolejki                |
| 6:30–7:30 | TEST-4 bez uruchamiania. Wymiana poda a odzyskanie zadania. Ograniczenia jednego węzła |

Jeśli nie ma potwierdzonych wyników testów, przedstaw tylko ich metodę i kryteria. Materiały z próby wyraźnie odróżnij od bieżących pomiarów.
