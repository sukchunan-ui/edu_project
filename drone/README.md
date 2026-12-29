# 강화 드론 (Ganghwa Drone)

강화도 지형 위를 날아다니는 three.js 웹 게임. 정적 파일만 사용하므로 GitHub Pages에서 그대로 동작합니다.

- 실행: 저장소 루트에서 `python3 -m http.server` 후 `http://localhost:8000/drone/`
- 조작: W/S 전진·후진, A/D 회전, Space/C 상승·하강, Shift 부스트, 마우스 드래그·↑↓ 카메라, V 시점 전환, T 자동 투어. 모바일은 가상 스틱.
- 데이터: `python3 drone/tools/fetch_terrain.py` (고도), `python3 drone/tools/fetch_osm.py` (도로·건물, 선택)
- 설계와 라이선스 조사: [DESIGN.md](DESIGN.md)
- 출처: USGS SRTM/GMTED2010 (AWS Terrain Tiles), three.js (MIT). 게임 안 "출처" 버튼에 전문이 있습니다.

## 사진과 OSM
- 시작 화면의 "지표 사진"에서 선택: 사진 없음 / Sentinel-2(기본, 키 불필요) / 브이월드(키 필요). 키는 브라우저에만 저장됩니다.
- "도로·건물 내려받기" 버튼은 브라우저에서 OpenStreetMap(Overpass)을 직접 불러와 저장합니다. `python3 drone/tools/fetch_osm.py` 로 `data/osm.json` 을 만들어 저장소에 올려도 됩니다.
- 출처: Sentinel-2 © EOX/Copernicus (CC BY-NC-SA, 비상업), OSM © contributors (ODbL), 브이월드 (공공누리 제1유형). 게임 안 "출처"에도 표시됩니다.

## 도로·건물·장소 데이터 (Overture Maps)
`drone/data/osm.json`(약 9 MB)은 `python3 drone/tools/fetch_overture.py`로 만든 정적 파일입니다. Overture Maps Foundation 공개 GeoParquet에서 강화도 범위의 도로·건물·물·숲을 잘라 담았고, 게임이 시작할 때 바로 읽습니다(내려받기 버튼 불필요).
`drone/data/places.json`은 이름표·미니맵에 쓰는 명소 21곳입니다. 출처: © OpenStreetMap contributors, Overture Maps Foundation (항목별 라이선스는 원 데이터 기준).
