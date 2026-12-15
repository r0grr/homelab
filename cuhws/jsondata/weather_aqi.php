<?php
// Function to get cached or fresh Weather.com AQI data for Sallent
function get_weather_aqi() {
    $cache_file = __DIR__ . '/weather_aqi.json';
    $cache_time = 1200;       // 20 minutes normal cache
    $error_retry_time = 300;  // 5 minutes before retrying failed API requests
    $max_stale_time = 3600;   // Max 1 hour grace window for brief outages
    $weather_url = 'https://weather.com/ca-AD/es/barcelona/city/sallent/air-quality';

    $cached = null;
    if (file_exists($cache_file)) {
        $decoded = @json_decode(@file_get_contents($cache_file), true);
        if (!empty($decoded) && is_array($decoded)) {
            $cached = $decoded;
        }
    }

    $now = time();
    if ($cached !== null) {
        $is_avail = !empty($cached['available']);
        $checked_at = intval($cached['checked_at'] ?? $cached['updated_at'] ?? 0);
        $updated_at = intval($cached['updated_at'] ?? 0);

        if ($is_avail && ($now - $updated_at) < $cache_time) {
            return $cached;
        }
        if ($is_avail && ($now - $updated_at) <= $max_stale_time && ($now - $checked_at) < $error_retry_time) {
            return $cached;
        }
        if (!$is_avail && ($now - $checked_at) < $error_retry_time) {
            return $cached;
        }
    }

    $ctx = stream_context_create([
        'http' => [
            'timeout' => 4,
            'header' => "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)\r\n"
        ],
        'ssl' => [
            'verify_peer' => false,
            'verify_peer_name' => false
        ]
    ]);

    $api_key = '71f92ea9dd2f4790b92ea9dd2f779061';
    $url = "https://api.weather.com/v3/wx/globalAirQuality?geocode=41.7925,1.8950&language=ca-AD&scale=EPA&format=json&apiKey={$api_key}";

    $res = @file_get_contents($url, false, $ctx);
    if ($res !== false) {
        $data = @json_decode($res, true);
        if (!empty($data['globalairquality']) && isset($data['globalairquality']['airQualityIndex']) && is_numeric($data['globalairquality']['airQualityIndex'])) {
            $gaq = $data['globalairquality'];
            $aqi = intval($gaq['airQualityIndex']);

            if ($aqi <= 50) {
                $color = '#00e400';
                $cat = 'Bona';
            } elseif ($aqi <= 100) {
                $color = '#f1c40f';
                $cat = 'Moderada';
            } elseif ($aqi <= 150) {
                $color = '#ff7e00';
                $cat = 'Perjudicial (G. Sensibles)';
            } elseif ($aqi <= 200) {
                $color = '#e74c3c';
                $cat = 'Insalubre';
            } else {
                $color = '#8f3f97';
                $cat = 'Molt Insalubre';
            }

            $pollutants = $gaq['pollutants'] ?? [];
            $pm25 = (isset($pollutants['PM2.5']['amount']) && is_numeric($pollutants['PM2.5']['amount'])) ? round(floatval($pollutants['PM2.5']['amount']), 1) : null;
            $pm10 = (isset($pollutants['PM10']['amount']) && is_numeric($pollutants['PM10']['amount'])) ? round(floatval($pollutants['PM10']['amount']), 1) : null;
            $o3   = (isset($pollutants['O3']['amount']) && is_numeric($pollutants['O3']['amount'])) ? round(floatval($pollutants['O3']['amount']), 1) : null;
            $no2  = (isset($pollutants['NO2']['amount']) && is_numeric($pollutants['NO2']['amount'])) ? round(floatval($pollutants['NO2']['amount']), 1) : null;

            $msg = $gaq['messages']['General']['text'] ?? "Qualitat de l'aire acceptable per a la majoria de persones.";
            $now = time();

            $output = [
                'available' => true,
                'updated_at' => $now,
                'checked_at' => $now,
                'hora' => date('H:i', $now),
                'data' => date('d/m/Y', $now),
                'data_curta' => date('d/m', $now),
                'aqi' => $aqi,
                'category' => $cat,
                'color' => $color,
                'primary_pollutant' => $gaq['primaryPollutant'] ?? '--',
                'pm25' => $pm25,
                'pm10' => $pm10,
                'o3' => $o3,
                'no2' => $no2,
                'message' => $msg,
                'url' => $weather_url
            ];

            @file_put_contents($cache_file, json_encode($output, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE), LOCK_EX);
            return $output;
        }
    }

    // Keep recent valid cache within brief outage window (<= 1 hour)
    $now = time();
    if ($cached !== null && !empty($cached['available']) && ($now - intval($cached['updated_at'] ?? 0)) <= $max_stale_time) {
        $cached['checked_at'] = $now;
        @file_put_contents($cache_file, json_encode($cached, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE), LOCK_EX);
        return $cached;
    }

    $unavailable = [
        'available' => false,
        'updated_at' => 0,
        'checked_at' => $now,
        'hora' => '--:--',
        'data' => '--/--/----',
        'data_curta' => '--/--',
        'aqi' => null,
        'category' => 'Sense dades temporalment',
        'color' => '#64748b',
        'primary_pollutant' => '--',
        'pm25' => null,
        'pm10' => null,
        'o3' => null,
        'no2' => null,
        'message' => "No s'han pogut obtenir les dades de qualitat de l'aire temporalment.",
        'url' => $weather_url
    ];

    @file_put_contents($cache_file, json_encode($unavailable, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE), LOCK_EX);
    return $unavailable;
}

// If accessed directly via URL, output JSON with headers
if (isset($_SERVER['SCRIPT_FILENAME']) && realpath(__FILE__) === realpath($_SERVER['SCRIPT_FILENAME'])) {
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(get_weather_aqi(), JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE);
    exit;
}
