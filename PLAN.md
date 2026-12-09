# Plan projektu: „AssetVault” – menedżer assetów gamedev na Google Cloud

> Dokument dla modelu AI (agenta kodującego). Przeczytaj go w całości przed rozpoczęciem pracy.
> Nazwa „AssetVault” jest robocza – można ją zmienić.

## 1. Kontekst

Jesteśmy 3-osobowym zespołem tworzącym grę. Potrzebujemy własnej aplikacji desktopowej do
przechowywania, wersjonowania i przeglądania assetów – coś w rodzaju Anchorpointa, ale z
magazynem plików w **Google Cloud Storage (GCS)**.

**Na start aplikacja będzie używana do przechowywania:**

- **dźwięków** – `.wav`, `.ogg`, `.mp3`, `.flac`
- **modeli 3D** – `.blend`, `.fbx`, `.obj`, `.gltf`, `.glb`
- **grafik** – `.png`, `.jpg`, `.tga`, `.psd`, `.exr`, `.kra`, `.svg`

Integracja z konkretnym silnikiem gry nie jest teraz wymagana – repozytorium assetów ma być
niezależne od silnika. Architektura ma jednak pozwalać na dodanie tego później.

## 2. Cel i zasada działania

Aplikacja to graficzna nakładka na **Git + Git LFS**:

- Git przechowuje historię, opisy zmian i małe pliki tekstowe (metadane, konfiguracja).
- Duże pliki binarne trafiają do **Git LFS**, którego magazynem jest **bucket GCS**.
- Własny **serwer Git LFS** (Batch API + Locking API) działa na **Cloud Run**.
- Blokady plików (locks) są przechowywane w **Firestore**.
- Użytkownicy logują się **kontem Google**; dostęp ma tylko lista dozwolonych adresów e-mail.

Kluczowa zasada wydajności: **pliki nie przechodzą przez serwer**. Serwer wydaje klientowi
podpisane URL-e (V4 signed URLs), a klient wysyła/pobiera dane bezpośrednio z GCS.

```
┌───────────────────────────────┐
│  Aplikacja desktop (Tauri)    │  przeglądarka assetów, podglądy,
│  React + Astryx               │  locki, Pobierz / Zapisz / Wyślij
│  pod spodem: git + git-lfs    │
└──────┬──────────────┬─────────┘
       │ git          │ LFS Batch API + Locking API (HTTPS)
       ▼              ▼
┌────────────┐  ┌──────────────────────────┐
│ Repo Git   │  │ Serwer LFS – Cloud Run   │
│ (GitHub /  │  │ • weryfikacja tokenu     │
│ GitLab /   │  │   Google + allowlista    │
│ Gitea)     │  │ • signed URLs do GCS     │
└────────────┘  │ • locki w Firestore      │
                └──────┬───────────────────┘
                       ▼
              ┌──────────────────┐
              │ Bucket GCS       │  obiekty LFS adresowane SHA-256
              └──────────────────┘
```

## 3. Stos technologiczny

| Warstwa | Technologia |
| --- | --- |
| Aplikacja desktop | **Tauri 2** (Rust) + **React + TypeScript** (Vite) |
| UI | **Astryx** (design system Meta na StyleX) + zasady **Hallmark** + elementy **Hairline** |
| Serwer LFS | TypeScript (Node) albo Go – kontener na **Cloud Run** |
| Magazyn | **Google Cloud Storage** (jeden bucket, region w UE, np. `europe-central2`) |
| Blokady / metadane | **Firestore** (tryb Native) |
| Logowanie | Google OAuth 2.0 (Desktop flow z PKCE) → ID token weryfikowany przez serwer |
| Infrastruktura | skrypt `gcloud` albo Terraform w katalogu `infra/` |
| Podgląd 3D | three.js (GLTFLoader, FBXLoader, OBJLoader) |
| Podgląd audio | Web Audio API + rysowanie waveformu (np. wavesurfer.js) |

## 4. Struktura repozytorium projektu

```
assetvault/
├─ apps/
│  └─ desktop/          # Tauri + React
├─ services/
│  └─ lfs-server/       # serwer Git LFS dla Cloud Run
├─ infra/               # gcloud/Terraform: bucket, Firestore, Cloud Run, IAM
├─ templates/
│  └─ asset-repo/       # szablon repo assetów: .gitattributes, .gitignore, README
├─ docs/                # instrukcje wdrożenia i użytkowania (PL)
└─ PLAN.md
```

Szablon `.gitattributes` dla repo assetów musi kierować do LFS co najmniej:
`*.wav *.ogg *.mp3 *.flac *.blend *.fbx *.obj *.gltf *.glb *.bin *.png *.jpg *.jpeg *.tga *.psd *.exr *.kra`
oraz oznaczać pliki binarne jako blokowalne (`lockable`).
`.gitignore` ma wykluczać m.in. `*.blend1`, `*.blend2`, pliki tymczasowe i cache systemowe.

## 5. Etapy prac

Każdy etap kończy się działającym, przetestowanym stanem. Nie przechodź dalej, dopóki
kryteria akceptacji poprzedniego etapu nie są spełnione.

### Etap 1 – Infrastruktura i serwer LFS (MVP)

- `infra/`: bucket GCS (uniform bucket-level access, brak dostępu publicznego, wersjonowanie
  obiektów opcjonalnie), konto serwisowe dla Cloud Run z minimalnymi uprawnieniami.
- `services/lfs-server`: implementacja **Git LFS Batch API** (`POST /objects/batch`) –
  dla `upload` i `download` zwraca signed URL-e; obsługa `verify`.
- Autoryzacja: nagłówek z tokenem Google, weryfikacja ID tokena, allowlista e-maili w
  zmiennej środowiskowej lub w Firestore.
- Obsługa dużych plików (kilka GB) – signed URL-e muszą działać dla pojedynczego PUT; jeśli
  trzeba, rozważ resumable upload.
- Przed pisaniem własnego serwera **sprawdź gotowe open-source'owe serwery LFS z backendem GCS**
  (np. Giftless) i oceń, czy nie lepiej je wdrożyć/rozszerzyć. Uzasadnij decyzję w `docs/`.

**Akceptacja:** zwykłe `git` + `git lfs` z linii komend potrafi wypchnąć i pobrać plik
`.blend` 500 MB oraz `.wav` przez nasz serwer; obiekt widać w buckecie; osoba spoza
allowlisty dostaje 403.

### Etap 2 – Blokady plików

- **Git LFS Locking API**: `POST /locks`, `GET /locks`, `POST /locks/verify`,
  `POST /locks/:id/unlock` (z `force` dla wymuszenia).
- Blokady w Firestore, zakładane w transakcji (nie da się zablokować pliku dwa razy).

**Akceptacja:** `git lfs lock`, `git lfs locks`, `git lfs unlock` działają; push pliku
zablokowanego przez inną osobę jest odrzucany.

### Etap 3 – Aplikacja desktop v1

- Logowanie Google (PKCE, token w systemowym keychainie – nigdy w pliku jawnym).
- Wybór/klonowanie repo assetów; automatyczna konfiguracja `lfs.url` i credential helpera.
- Widok zmian: lista zmodyfikowanych plików, pole opisu, przyciski **Pobierz zmiany**
  (pull), **Zapisz** (commit), **Wyślij** (push) – bez terminologii Gita w UI dla artystów.
- Kłódki przy plikach zablokowanych + kto blokuje; przycisk „Zablokuj do edycji”.
  Pliki zablokowane przez innych są lokalnie tylko do odczytu.
- Pasek postępu dla wysyłania/pobierania dużych plików, czytelne komunikaty błędów po polsku.

**Akceptacja:** osoba nietechniczna przechodzi pełny cykl pull → lock → edycja → commit →
push bez terminala na Windows i macOS.

### Etap 4 – Przeglądarka assetów v2

- Widok siatki z miniaturami i widok listy; filtrowanie po typie (dźwięki / modele / grafiki).
- **Grafiki:** miniatury i podgląd pełnoekranowy (PSD/EXR – przynajmniej miniatura spłaszczona).
- **Modele 3D:** podgląd w three.js z obracaniem; miniatury dla `.blend` czytane z miniatury
  osadzonej w pliku (bez uruchamiania Blendera, jeśli to możliwe).
- **Dźwięki:** odtwarzacz z waveformem, długość, częstotliwość próbkowania, liczba kanałów.
- Tagi i status assetu (np. „szkic”, „do poprawy”, „zatwierdzony”) zapisywane w pliku
  metadanych w repo (np. `.assetvault/meta.json`) lub w Firestore – zaproponuj i uzasadnij.
- Wyszukiwanie po nazwie, tagu, autorze, dacie.
- Historia pliku z możliwością przywrócenia poprzedniej wersji.
- Cache miniatur lokalnie; opcjonalnie generowanie miniatur w chmurze (Cloud Function na
  nowy obiekt w buckecie) – tylko jeśli lokalne generowanie okaże się niewystarczające.

### Etap 5 (później, opcjonalnie)

- Dodatek do Blendera („Wyślij do AssetVault” / „Pobierz z AssetVault”).
- Integracja z silnikiem gry (do ustalenia).
- Częściowe pobieranie (sparse checkout / `lfs.fetchinclude`) dla dużych repo.

## 6. Narzędzia, których chcemy użyć

Używaj poniższych narzędzi tam, gdzie mają sens. **Jeśli któreś jest potrzebne, zainstaluj je
samodzielnie do projektu** (jako zależność projektu lub skill agenta). Przed instalacją
sprawdź aktualne instrukcje w oficjalnym repozytorium/README, bo komendy mogą się zmieniać.
Każdą instalację opisz krótko w `docs/tools.md` (co, po co, jaką komendą).

### Hallmark – kierunek wizualny UI

- Co to jest: open-source'owy „design skill” dla agentów AI (Claude Code, Cursor, Codex)
  od Together AI, repo `Nutlope/hallmark`. Zestaw zasad typografii, koloru, layoutu i ruchu,
  który ma sprawić, że UI nie wygląda jak generyczny output AI. Ma tryby: build (domyślny),
  `audit`, `redesign`, `study`.
- Jak użyć: zainstaluj jako skill agenta (README podaje instalację przez `npx skills add`).
  Użyj go przy projektowaniu ekranów aplikacji w Etapie 3–4 oraz `audit` na koniec każdego
  etapu z UI.
- Uwaga: Hallmark ustala kierunek wizualny, ale **komponenty pochodzą z Astryx** – nie
  przepisuj komponentów Astryx na własne; dostosuj motyw Astryx do zasad Hallmark.

### Astryx – design system / komponenty UI

- Co to jest: open-source'owy design system od Meta oparty na React + StyleX, z dużym zbiorem
  dostępnych (a11y) komponentów, motywami, CLI i serwerem MCP przyjaznym agentom AI.
- Jak użyć: główna biblioteka komponentów aplikacji desktopowej (pakiety `@astryxdesign/*`
  + `@stylexjs/stylex`, CLI `@astryxdesign/cli`). Korzystaj z CLI (`astryx component --list`,
  `astryx component <Nazwa>`) zamiast zgadywać propsy. Jeśli dostępny jest serwer MCP Astryx,
  podłącz go. Skonfiguruj StyleX w Vite zgodnie z dokumentacją.
- Przypnij wersje pakietów (dokładne numery w `package.json`).

### Hairline – detale wizualne / komponenty ozdobne

- Prawdopodobnie chodzi o bibliotekę **Hairline** autorstwa lucasmarkes (`@lucasmarkes/hairline`,
  komponenty na 21st.dev, skill `hairline-create`) – cienkie, „hairline'owe” animowane
  komponenty i ilustracje. Istnieje też niezależny, mały `hairline.css` (nsimona).
- **Przed instalacją potwierdź ze mną, którą wersję mamy na myśli**, jeśli nie jest to oczywiste.
- Jak użyć: oszczędnie – w stanach pustych (np. „brak assetów”), ekranach ładowania,
  ekranie logowania i drobnych akcentach. Nie zastępuj nim komponentów Astryx.

### Unslop – teksty w aplikacji i dokumentacji

- Co to jest: narzędzie (CLI/skill) usuwające typowe „AI-izmy” z tekstu.
  Uwaga: pod tą nazwą istnieje kilka różnych projektów – wybierz wersję CLI/skill do
  post-processingu tekstu (np. instalowaną przez `npm` lub `pipx`) i zapisz, którą wybrałeś.
- Jak użyć: przepuść przez Unslop teksty interfejsu (komunikaty, puste stany, onboarding),
  `README` i `docs/` przed zakończeniem każdego etapu. Teksty UI są **po polsku** – jeśli
  narzędzie słabo radzi sobie z polskim, użyj go tylko do angielskiej dokumentacji
  technicznej i zaznacz to w `docs/tools.md`.

## 7. Wymagania niefunkcjonalne

- **Bezpieczeństwo:** żadnych kluczy, sekretów ani plików konta serwisowego w repo i w
  binarce aplikacji. Bucket prywatny. Signed URL-e krótkożyjące (np. 15 min). Tokeny
  użytkownika w keychainie systemu.
- **Koszty:** projektuj z myślą o kosztach transferu z GCS (egress) – lokalny cache LFS,
  pobieranie tylko potrzebnych plików, brak zbędnych pobrań przy generowaniu miniatur.
  Cloud Run ze skalowaniem do zera.
- **Platformy:** Windows i macOS obowiązkowo, Linux mile widziany.
- **Język UI:** polski. Kod, nazwy w kodzie i komentarze: angielski.
- **Odporność:** przerwane wysyłanie da się wznowić; aplikacja nigdy nie usuwa lokalnych
  zmian użytkownika bez potwierdzenia.
- **Testy:** testy jednostkowe serwera LFS (Batch + Locking API), test integracyjny
  pełnego cyklu push/pull na emulatorze lub testowym buckecie.

## 8. Zasady pracy dla agenta

1. Zacznij od przeczytania całego planu i zadaj pytania, jeśli coś jest niejasne
   (szczególnie: Hairline, wybór hostingu repo Git, region GCP).
2. **Przed utworzeniem jakichkolwiek zasobów w Google Cloud, które kosztują pieniądze,
   pokaż mi listę zasobów i poczekaj na akceptację.** Nie wpisuj za mnie danych płatności.
3. Pracuj etapami (sekcja 5). Po każdym etapie: krótkie podsumowanie, co działa, jak to
   przetestować, co zostało.
4. Dokumentuj wdrożenie krok po kroku w `docs/deploy.md` tak, żeby osoba bez doświadczenia
   z GCP mogła je powtórzyć.
5. Nie dodawaj funkcji spoza planu bez pytania.
