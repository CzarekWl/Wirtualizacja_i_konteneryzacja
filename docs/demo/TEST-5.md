# TEST-5 (#23) · Od żądania HTTP do wyniku w PostgreSQL

**Plan 7 min 30 s. Próba na żywo pozostaje do wykonania.** Wszystkie czasy to budżety wraz z komentarzem. Użyj Bash w katalogu głównym repozytorium. T1 to jeden nieprzerwany terminal prezentera, T2–T4 utrzymują połączenia w tle, T5 służy do k6. Poza trzema poleceniami port-forward wszystkie bloki kończą działanie samodzielnie.

## Lista przygotowań przed pokazem

### 1. Stanowisko i dane

- [ ] Użyj wydzielonego profilu lokalnego, domyślnych nazw i portów oraz czystych sesji bez nadpisanych zmiennych klastra, Terraform i OpenBao. Wyłącz nagrywanie, śledzenie poleceń i powiadomienia. W T1 sprawdź narzędzia, gałąź i wersje. Wymagane są Node.js ≥24.8, pnpm ≥12.21, Terraform ≥1.9, Docker z lokalnym daemonem i siecią hosta, Minikube (2 CPU, 6144 MB), Kubernetes v1.37.0 według README oraz przeglądarka. Potrzebujesz też `jq`. Jeśli chcesz skopiować dane logowania Grafany przez schowek w systemie Linux z X11, sprawdź dostępność `xclip` poleceniem `command -v xclip`. Jeśli nie zwróci ścieżki, użyj wcześniej zalogowanej sesji lub menedżera haseł.

```bash
set +x
set -o pipefail
git status -sb
test "$(git branch --show-current)" = feat/test-5-demo-scenario
git rev-parse HEAD origin/main
command -v git node pnpm docker minikube kubectl helm terraform openssl python3 flock curl jq
node -v
pnpm -v
terraform version
docker info >/dev/null
pnpm install --frozen-lockfile
minikube profile list
DEMO=$(mktemp -d)
```

- [ ] Zatrzymaj przygotowania przy błędzie lub nieoczekiwanej gałęzi. Zachowaj katalog wskazany przez `$DEMO` w T1 do końca pokazu. Potrzebujesz uprawnień do wdrożenia, odczytu zasobów i logów, exec i port-forward. Nie uruchamiaj Compose, innych klientów, skalowania ani testów w trakcie pokazu.
- [ ] Sprawdź prywatnie konfigurację według [README](../../README.md#setup). Tylko przy braku pliku utwórz go i uzupełnij w prywatnym edytorze. Hasła muszą być bezpieczne dla URL i Cuttlefish, bez `#` i skrajnych spacji. Nie wyświetlaj pliku, nie dodawaj go do Git ani nie nadpisuj danych po rotacji.

```bash
test -e .env || (umask 077 && cp .env.example .env)
git check-ignore .env
```

### 2. OpenBao w T1 — wybierz jedną ścieżkę

- [ ] **Istniejąca instalacja.** Sprawdź zgodność lokalnego stanu Terraform, TLS i pliku inicjalizacji z profilem. Przy braku profilu mimo istniejących danych lub braku plików przerwij i sprawdź [procedurę odzyskiwania](../openbao/README.md#operations). Po zatrzymaniu uruchom profil, poczekaj na Running i ręcznie odpieczętuj OpenBao. Dla działającego, odpieczętowanego serwera pomiń start i unseal.

```bash
test -s ~/.openbao/jobs/init.json && test -s ~/.openbao/jobs/tls/ca.crt
minikube start -p jobs --driver=docker --cpus=2 --memory=6144
kubectl --context jobs -n openbao get pvc
kubectl --context jobs -n openbao wait --for=jsonpath='{.status.phase}'=Running pod/openbao-0 --timeout=180s
pnpm openbao:unseal
```

Oczekuj PVC `data-openbao-0` w stanie Bound. Po restarcie sprawdź również, czy istniejące pody aplikacji mają init container z punktu 3 pokazu.

- [ ] **Wyłącznie zupełnie nowa instalacja** bez starego stanu i plików. Wykonuj po jednym poleceniu, sprawdzaj plany przed zatwierdzeniem. Przed init serwer może być Running i jeszcze nie Ready. [Instrukcja Terraform](../../terraform/openbao/README.md) i [procedura OpenBao](../openbao/README.md) opisują szczegóły.

```bash
minikube start -p jobs --driver=docker --cpus=2 --memory=6144
terraform -chdir=terraform/openbao init
terraform -chdir=terraform/openbao apply -target=kubernetes_namespace_v1.openbao -var="kube_context=jobs"
pnpm openbao:tls
terraform -chdir=terraform/openbao apply -var="kube_context=jobs"
kubectl --context jobs -n openbao wait --for=jsonpath='{.status.phase}'=Running pod/openbao-0 --timeout=180s
pnpm openbao:init
pnpm openbao:unseal
pnpm openbao:configure
pnpm openbao:secrets
```

Chroń lokalny `~/.openbao/jobs/init.json` (0600). Nie pokazuj tokenów, udziałów Shamira, zawartości plików ani surowych logów. Nie wykonuj inicjalizacji, rotacji ani odtwarzania podczas pokazu.

### 3. Wdrożenie i materiał do TEST-4 w T1

- [ ] Poczekaj na serwer i injector. Wdróż Jobs z monitoringiem. Sprawdź komunikat `OpenBao preflight passed` przed budową obrazów. Skrypt sprawdza release, initialized, sealed i metadane aktualnych wersji `secret/jobs/postgres` i `secret/jobs/rabbitmq` (bez odczytu wartości). Brak, usunięcie lub zniszczenie wersji blokuje start. Sprawdź uprawnienia i stan KV poza pokazem, bez wymuszania zapisu.

```bash
kubectl --context jobs -n openbao wait --for=condition=Ready pod --all --timeout=180s
pnpm k8s:up
```

- [ ] **Opcjonalny zapis TEST-4** tylko na izolowanej instalacji, za zgodą na usunięcie jednego zajętego poda workera. Zarezerwuj kilkanaście minut. Możesz użyć istniejącego, sprawdzonego wyniku lub omówić kryteria bez uruchamiania testu. Przed testem poczekaj na stabilne repliki.

```bash
TF_VAR_worker_failure_test=true pnpm k8s:up
pnpm k8s:worker-failure | grep -E '^(Submitted job |Active first attempt on |Original pod gone after |Replacement Ready:|PASS: )' > "$DEMO/test4.txt" && grep '^PASS:' "$DEMO/test4.txt"
```

- [ ] **Po włączeniu trybu TEST-4 zawsze przywróć domyślną konfigurację przed prezentacją**, również po błędzie lub przerwaniu testu przez Ctrl+C. Wykonaj poniższy blok osobno. Poczekaj na udany rollout i potwierdź, że ostatnie polecenie zwraca `true` (brak zmiennej `WORKER_FAILURE_TEST` w konfiguracji workera). Jeśli wdrożenie lub kontrola się nie powiedzie, usuń przyczynę i powtórz ten krok przed pokazem.

```bash
TF_VAR_worker_failure_test=false pnpm k8s:up &&
  kubectl --context jobs -n jobs rollout status deploy/worker --timeout=120s &&
  kubectl --context jobs -n jobs get deploy worker -o json |
    jq -e 'all(.spec.template.spec.containers[].env[]?; .name != "WORKER_FAILURE_TEST")'
```

- [ ] Po ostatnim wdrożeniu sprawdź gotowość. Oczekuj udanych rolloutów, trzech gotowych workerów i działającego monitoringu. Pomiń zakończone pody zadań instalacyjnych. Przy Pending sprawdź wolne zasoby i PVC.

```bash
for ns in openbao jobs monitoring; do
  kubectl --context jobs -n "$ns" wait --for=condition=Ready pod --field-selector='status.phase!=Succeeded' --timeout=300s || break
done
kubectl --context jobs -n jobs get deploy,sts,pvc
kubectl --context jobs -n monitoring get pods
```

### 4. Połączenia i dowody

- [ ] T2, pozostaw otwarty dla API.

```bash
kubectl --context jobs -n jobs port-forward svc/api 8080:3000
```

- [ ] T3, pozostaw otwarty dla Grafany. Skrypt wypisuje dane logowania na stdout, dlatego przekierowanie jest obowiązkowe. Użyj zapisanej prywatnie sesji lub menedżera haseł. Przy pierwszym logowaniu na Linux/X11 z xclip i wyłączoną historią schowka możesz przenieść pola bezpośrednio do formularza poleceniami poniżej.

```bash
pnpm k8s:grafana >/dev/null
```

Tylko w wariancie z `xclip` wykonuj polecenia w T1 pojedynczo. Po każdej z dwóch pierwszych linii wklej do odpowiedniego pola w [Grafanie](http://127.0.0.1:3001/d/jobs-live/jobs-live), potem wyczyść schowek. Rób to wyłącznie poza transmisją.

```bash
kubectl --context jobs -n monitoring get secret kube-prometheus-stack-grafana -o go-template='{{index .data "admin-user" | base64decode}}' | xclip -selection clipboard
kubectl --context jobs -n monitoring get secret kube-prometheus-stack-grafana -o go-template='{{index .data "admin-password" | base64decode}}' | xclip -selection clipboard
printf '' | xclip -selection clipboard
```

- [ ] T4, pozostaw otwarty dla Prometheusa.

```bash
pnpm k8s:monitoring
```

- [ ] T1, oczekuj HTTP 200 i dostępnych serii. W [Prometheus](http://127.0.0.1:9090) sprawdź Status → Target health dla API, workerów i RabbitMQ (UP). W Jobs live wybierz namespace jobs, ostatnie 15 min i odświeżanie co 5 s. Zapisz stan początkowy jobs.dead. Poczekaj na pustą kolejkę jobs i brak ruchu. Przy zaległościach wyjaśnij przyczynę przed próbą, nie czyść tabel ani kolejek.

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:3001/api/health | jq .database
curl -fsSG http://127.0.0.1:9090/api/v1/query --data-urlencode 'query=sum by(queue)(rabbitmq_queue_messages{namespace="jobs",queue=~"jobs|jobs.dead"})' | jq '.data.result[] | [.metric.queue,.value[1]]'
```

- [ ] T5, sprawdź obraz Docker i połączenie z hostem. Oczekuj Load run ID i spełnionych progów. Na Docker Desktop włącz host networking, na WSL uruchom forward i Docker w tym samym środowisku. k6 i ręczne POST pozostawiają rzeczywiste rekordy. Zanotuj identyfikatory, porównuj tylko bieżący UUID i przedział czasu. Odczekaj po rozgrzewce aż ruch ustanie.

```bash
BASE_URL=http://127.0.0.1:8080 RATE=2 DURATION=10s pnpm k8s:load
```

- [ ] T1, zbierz wynik TEST-3 wcześniej, bo samo oczekiwanie na bazę może zająć dwie minuty. Wymagaj kodu 0, liczników o sumie 100, Overlapping jobs i PASS. Test usuwa własne dopasowane ukończone rekordy. W razie błędu sprawdź stabilność workerów i dostęp do logów przed powtórką.

```bash
pnpm k8s:parallelism | grep -E 'matching completion logs$|^Overlapping jobs:|^PASS:' > "$DEMO/test3.txt" && grep '^PASS:' "$DEMO/test3.txt"
```

- [ ] Przygotuj z próby oznaczone datą, sprawdzone zrzuty zasobów, bezpiecznych pól OpenBao, odpowiedzi API i wykresów. Pokazuj wyłącznie udane wyniki testów. Materiały archiwalne zawsze zapowiadaj jako zapis z próby. Przed startem wyczyść ekran T1 i T5, udostępniaj tylko te okna i kartę dashboardu.

## Pokaz na żywo · 7:30

Uruchom stoper. Polecenia wklejaj blokami. Po 10 s bez odpowiedzi przerwij wiszące zapytanie Ctrl+C i użyj wskazanego wariantu awaryjnego. Wyjątkiem jest zaplanowany przebieg k6.

### 1. 0:00–0:45 · Co zobaczy klient? (45 s, T1)

```bash
curl -fsS --max-time 3 -o /dev/null -w 'GET /health HTTP %{http_code}\n' http://127.0.0.1:8080/health
```

**Ekran** — `GET /health HTTP 200`. **Awaria** — sprawdź T2 poza pokazem, teraz przejdź do zasobów.

> Wyobraźmy sobie, że użytkownik wysyła plik CSV do analizy. Czy musi trzymać połączenie aż do końca obliczeń? Nasze API w Node.js i TypeScript zwraca identyfikator. RabbitMQ przekazuje pracę jednemu z workerów, a PostgreSQL przechowuje stan i wynik. Za chwilę sprawdzimy ten mechanizm na sumie trzech liczb. Kubernetes utrzymuje repliki, Terraform zarządza wdrożeniami Helm, a OpenBao dostarcza dane dostępowe. Prometheus zbiera metryki, które obejrzymy w Grafanie. Odpowiedź 200 mówi na razie tylko, że API odpowiada.

### 2. 0:45–1:45 · Infrastruktura

**0:45–1:05 · 20 s, T1**

```bash
minikube status -p jobs
```

**Ekran** — host, kubelet i apiserver Running. **Awaria** — jeśli Minikube odpowiada wolno, przejdź do kubectl.

> Wszystko działa lokalnie w profilu jobs. Rozdzieliliśmy role między pody, ale działają na jednej maszynie. Utrata całego węzła byłaby poważniejsza niż utrata jednego procesu.

**1:05–1:45 · 40 s, T1**

```bash
kubectl --context jobs -n jobs get deploy,sts,pvc
kubectl --context jobs -n jobs get pods
```

**Ekran** — Deployment api i worker, StatefulSet postgres i rabbitmq, PVC Bound, pody Running i Ready. **Awaria** — pokaż zrzut z próby, nazwij aktualny brak gotowości.

> API i workery są bezstanowe. Kubernetes może zastąpić ich pody, bo stan zadania przechowujemy poza procesem. PostgreSQL i RabbitMQ mają stabilne nazwy podów i własne wolumeny. Spójrzmy na kolumnę READY. Liczba gotowych replik powinna odpowiadać liczbie żądanej. To jeszcze nie mówi nam, czy każdy worker faktycznie dostaje pracę. Do tego wrócimy po wysłaniu zadania.

### 3. 1:45–2:45 · OpenBao

**1:45–2:10 · 25 s, T1**

```bash
kubectl --context jobs -n openbao exec openbao-0 -- bao status -format=json | jq '{initialized,sealed}'
```

**Ekran** — `initialized: true`, `sealed: false`. **Awaria** — przy sealed lub braku dostępu przejdź na zapis próby. Nie odpieczętowuj na ekranie.

> OpenBao ma osobny stos Terraform i jeden węzeł Raft z trwałym wolumenem. Nie zapewnia wysokiej dostępności. Po restarcie ręcznie odpieczętowujemy go udziałami Shamira. Przed wdrożeniem k8s:up sprawdził też metadane obu wpisów KV v2. Teraz widzimy wyłącznie stan serwera.

**2:10–2:45 · 35 s, T1**

```bash
kubectl --context jobs -n jobs get pods -o custom-columns='POD:.metadata.name,SA:.spec.serviceAccountName,INIT:.spec.initContainers[*].name,EXIT:.status.initContainerStatuses[*].state.terminated.exitCode,APP:.spec.containers[*].name'
```

**Ekran** — jobs-api, jobs-worker, jobs-postgres i jobs-rabbitmq, `vault-agent-init` z kodem 0, po jednym kontenerze aplikacji. **Awaria** — jeśli brakuje init, pokaż zrzut z próby i zaznacz, że bieżące wstrzyknięcie jest niepotwierdzone.

> Injector dodaje kontener startowy. Agent uwierzytelnia się w OpenBao tokenem ServiceAccount przez Kubernetes Auth. Rola ogranicza odczyt do potrzebnych ścieżek. Agent zapisuje pliki w pamięci i kończy pracę. API i worker czytają jobs.json, PostgreSQL osobne pliki, a RabbitMQ plik konfiguracji. Nie trzymamy tych danych w zwykłych Secretach aplikacji. Lokalny Docker Compose nadal korzysta z .env.

### 4. 2:45–4:00 · Jedno zadanie

**2:45–3:20 · 35 s, T1**

```bash
id=
reply=$(curl -fsS --max-time 5 -H 'Content-Type: application/json' \
  -d '{"type":"sum","payload":{"numbers":[1,2,3]}}' \
  -w '\n%{http_code}' http://127.0.0.1:8080/jobs) &&
  [[ ${reply##*$'\n'} == 202 ]] &&
  id=$(jq -er 'select(.status=="pending") | .id | select(test("^[0-9a-fA-F-]{36}$"))' <<< "${reply%$'\n'*}") &&
  printf 'HTTP 202\n%s\n' "${reply%$'\n'*}"
```

**Ekran** — HTTP 202, JSON z `id` (UUID) i `status` równym `pending`. **Awaria** — przy braku potwierdzenia nie ponawiaj POST w ciemno. Pokaż obie odpowiedzi z próby.

> Ile wynosi jeden plus dwa plus trzy? Znamy wynik, więc łatwo sprawdzimy poprawność całej ścieżki. Klient wysyła POST na /jobs. API zapisuje zadanie w PostgreSQL i publikuje wiadomość w RabbitMQ. Kod 202 potwierdza przyjęcie. Zwrócony identyfikator zapisuję w zmiennej, żeby za chwilę odpytać dokładnie to samo zadanie.

**3:20–4:00 · 40 s, T1**

```bash
if [[ -n $id ]]; then
  for i in {1..5}; do
    job=$(curl -fsS --max-time 2 "http://127.0.0.1:8080/jobs/$id") || break
    jq '{id,status,result}' <<< "$job"
    jq -e '.status=="pending" or .status=="processing"' <<< "$job" >/dev/null || break
    sleep 1
  done
fi
```

**Ekran** — ten sam UUID, `completed`, `"result": {"sum": 6}`. Pierwszy GET może już zwrócić wynik. **Awaria** — po pięciu odczytach lub przy failed pokaż ostatni stan, następnie oznaczony zrzut sukcesu.

> Worker odbiera wiadomość z kolejki jobs, przejmuje zadanie, liczy sumę i zapisuje wynik w PostgreSQL. Potem potwierdza odbiór wiadomości. GET /jobs z naszym UUID odczytuje stan z bazy. Przy tak krótkim obliczeniu łatwo przegapić processing. Porównuję identyfikatory i sprawdzam szóstkę. Teraz wiemy, że przynajmniej jeden worker wykonał zadanie.

### 5. 4:00–5:00 · Równoległość

**4:00–4:20 · 20 s, T1**

```bash
kubectl --context jobs -n jobs get pods -l app=worker
```

**Ekran** — trzy różne nazwy, każda 1/1 Running. **Awaria** — podaj rzeczywistą liczbę gotowych podów i oddziel ją od historii testu.

> Trzy repliki konsumują z tej samej kolejki. Nie oczekujemy idealnego podziału po jednej trzeciej. Jak odróżnić gotowość trzech procesów od rzeczywistej pracy w tym samym czasie?

**4:20–5:00 · 40 s, T1**

```bash
grep -q '^PASS:' "$DEMO/test3.txt" && cat "$DEMO/test3.txt"
```

**Ekran** — wcześniejszy TEST-3, co najmniej dwa dodatnie liczniki, Overlapping jobs i PASS. Wskaż dwie nazwy i ich faktyczne liczby. **Awaria** — użyj zrzutu TEST-3. Bez wyniku omów tylko metodę.

> To zapis wcześniejszego testu stu zadań. Skrypt dopasował identyfikatory do logów ukończenia na konkretnych podach. Następnie porównał czasy rozpoczęcia i zakończenia z PostgreSQL. Wiersz Overlapping jobs wskazuje parę z różnych podów, dla której przedziały pracy się pokryły. Taki pomiar pozwala odróżnić równoległość od sytuacji, w której dwa workery pracują na zmianę.

### 6. 5:00–6:30 · Monitoring pod obciążeniem

**5:00–5:20 · 20 s, T1 i przeglądarka**

```bash
curl -fsS --max-time 3 http://127.0.0.1:3001/api/health | jq .database
```

Przełącz się na [Jobs live](http://127.0.0.1:3001/d/jobs-live/jobs-live) przez działający T3. **Ekran** — `"ok"` i wykresy. **Awaria** — użyj przygotowanego zrzutu, jeżeli sesja wygasła lub widać No data.

> Najpierw spójrzmy na prawy brzeg wykresów przed obciążeniem. Prometheus pobiera metryki API i workerów na osobnym porcie 9100. Grafana pokazuje także kolejkę z perspektywy brokera. Health check nie podbija wykresu żądań API.

**5:20–6:05 · 45 s, T5 i przeglądarka**

```bash
BASE_URL=http://127.0.0.1:8080 RATE=25 DURATION=30s pnpm k8s:load
```

Wróć od razu do wykresów. **Ekran** — Load run ID, wzrost API requests / s i Jobs / s po kolejnych próbkach. **Awaria** — przy błędzie Docker lub opóźnieniu pomiarów pokaż zrzut opisany czasem próby, bez ponownego obciążenia.

> k6 wysyła sumy i co piąte zadanie ze statystykami CSV. Ruch rośnie do 25 żądań na sekundę, na chwilę do 50 i opada. Porównajmy tempo przyjmowania żądań i kończenia zadań. Wykresy korzystają z okna 20 sekund, więc szczyt jest wygładzony. W RabbitMQ · jobs queue widzimy wiadomości gotowe i łącznie z niepotwierdzonymi. Nawet przy dużym ruchu kolejka może spaść do zera między pomiarami.

**6:05–6:30 · 25 s, T1 i przeglądarka**

```bash
kubectl --context jobs -n jobs get deploy worker
```

**Ekran** — READY 3/3, porównaj z Ready worker pods i RabbitMQ · jobs consumers. Sprawdź podsumowanie T5 (202, p95 poniżej 1 s, zero dropped iterations). **Awaria** — przy rozbieżności wskaż opóźnienie lub błąd jako wymagający sprawdzenia.

> Liczba gotowych podów i liczba konsumentów opisują różne rzeczy. Worker może być uruchomiony, a jeszcze nie odbierać wiadomości. Sprawdzam także Errors / s i Retries / s. Sam sukces HTTP w k6 nie dowodzi ukończenia każdego zadania.

### 7. 6:30–7:30 · Awaria i wnioski (60 s, T1)

```bash
if grep -qs '^PASS:' "$DEMO/test4.txt"; then
  cat "$DEMO/test4.txt"
else
  grep -E 'Replacement deadline missed|Recovery observed' scripts/k8s-worker-failure.ts
fi
```

**Ekran** — archiwalny TEST-4 z UUID, starym i nowym UID, czasem Replacement Ready i PASS. **Wariant bez zapisu** — widoczne linie kodu to kryteria testu. Powiedz wprost „Pokazuję kod testu, nie mam potwierdzonego pomiaru”. Przy awarii terminala omów kryteria ustnie.

> Co się stanie, jeśli worker zniknie po przejęciu zadania CSV? TEST-4 usuwa zajęty pod i mierzy dwa czasy. ReplicaSet ma 30 sekund na zastąpienie poda gotową repliką. Odzyskanie zadania trwa zwykle około pięciu minut. RabbitMQ ponownie udostępnia niepotwierdzoną wiadomość, ale w bazie obowiązuje jeszcze dzierżawa poprzedniej próby. Kolejka retry odracza pracę o dziesięć sekund za każdym razem. Test wymaga co najmniej dwóch prób, stanu completed i poprawnych statystyk CSV. Dostarczenie może się powtórzyć, więc nie zakładamy exactly-once. Pokazaliśmy, jak klient może odebrać wynik po czasie, jak mierzyć pracę wielu replik i jak obserwować kolejkę. Ograniczenia tego środowiska to pojedynczy węzeł, jeden serwer OpenBao i czas oczekiwania na wygaśnięcie dzierżawy.

## Lista kontrolna próby i zakończenie

- [ ] Po przygotowaniu uruchom stoper od zera. Wykonaj wszystkie bloki 1–7 z komentarzem, przełączaniem okien i oznaczeniem archiwaliów. Zapisuj czasy odcinków, również przy niepowodzeniu.

| Odcinek      | Plan               | Pomiar | Wynik / uwagi |
| ------------ | ------------------ | ------ | ------------- |
| 1            | 0:45               |        |               |
| 2a / 2b      | 0:20 / 0:40        |        |               |
| 3a / 3b      | 0:25 / 0:35        |        |               |
| 4a / 4b      | 0:35 / 0:40        |        |               |
| 5a / 5b      | 0:20 / 0:40        |        |               |
| 6a / 6b / 6c | 0:20 / 0:45 / 0:25 |        |               |
| 7            | 1:00               |        |               |
| Razem        | 7:30               |        |               |

- [ ] Potwierdź 200, 202, zgodne UUID i completed z sumą 6. Sprawdź dowód pracy dwóch podów i źródło materiału TEST-4.
- [ ] Sprawdź widoczność zmian na wykresach, wynik k6 i powrót kolejki do poziomu początkowego. Nie przypisuj wcześniejszych pików nowemu przebiegowi.
- [ ] Sprawdź czytelność z dystansu, szerokość kolumn, brak danych dostępowych na ekranie i zrzutach oraz poprawność filtrów OpenBao.
- [ ] Zaznacz przekroczenia. Jeśli metryki docierają późno, rozpocznij k6 wraz z otwarciem dashboardu. Skróć komentarz lub przećwicz przełączanie okien. Powtórz całość aż zmierzony czas wyniesie 7–8 minut.
- [ ] Po ostatnim pokazie zatrzymaj T2–T4 przez Ctrl+C. W T1 zatrzymaj profil, zachowując wolumeny. Usunięcie klastra usuwa też PVC Raft i sekrety. Po ponownym starcie wróć do procedury unseal.

```bash
minikube stop -p jobs
```
