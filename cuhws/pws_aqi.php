<?php
// Mòdul oficial de Qualitat de l'Aire per a Sallent via The Weather Channel (weather.com)
include_once(__DIR__ . '/jsondata/weather_aqi.php');
$aqi_data = get_weather_aqi();

$is_available = !empty($aqi_data['available']) && isset($aqi_data['aqi']) && is_numeric($aqi_data['aqi']);

if ($is_available) {
    $aqi = intval($aqi_data['aqi']);
    $category = htmlspecialchars($aqi_data['category'] ?? 'Moderada', ENT_QUOTES, 'UTF-8');
    $color = htmlspecialchars($aqi_data['color'] ?? '#f1c40f', ENT_QUOTES, 'UTF-8');
    $hora = htmlspecialchars($aqi_data['hora'] ?? date('H:i'), ENT_QUOTES, 'UTF-8');
    $data_curta = htmlspecialchars($aqi_data['data_curta'] ?? date('d/m'), ENT_QUOTES, 'UTF-8');
    $pm25 = (isset($aqi_data['pm25']) && is_numeric($aqi_data['pm25'])) ? floatval($aqi_data['pm25']) : null;
    $pm10 = (isset($aqi_data['pm10']) && is_numeric($aqi_data['pm10'])) ? floatval($aqi_data['pm10']) : null;
    $o3   = (isset($aqi_data['o3']) && is_numeric($aqi_data['o3'])) ? floatval($aqi_data['o3']) : null;
    $no2  = (isset($aqi_data['no2']) && is_numeric($aqi_data['no2'])) ? floatval($aqi_data['no2']) : null;
    $primary_pol = htmlspecialchars($aqi_data['primary_pollutant'] ?? '--', ENT_QUOTES, 'UTF-8');
} else {
    $aqi = '--';
    $category = 'Sense dades temporalment';
    $color = '#64748b';
    $hora = '--:--';
    $data_curta = '--/--';
    $pm25 = null;
    $pm10 = null;
    $o3 = null;
    $no2 = null;
    $primary_pol = '--';
}
?>
<div class="PWS_module_title">
    <span>Qualitat Aire &bull; Weather.com</span>
    <?php if ($is_available): ?>
        <span class="PWS_ol_time"><svg viewBox="0 0 32 32" width="7" height="7" fill="currentColor"><circle cx="16" cy="16" r="14"></circle></svg> <?php echo $data_curta . ' ' . $hora; ?></span>
    <?php else: ?>
        <span class="PWS_ol_time" style="color: #94a3b8;"><svg viewBox="0 0 32 32" width="7" height="7" fill="#94a3b8"><circle cx="16" cy="16" r="14"></circle></svg> Sense dades</span>
    <?php endif; ?>
</div>
<div class="PWS_body">
    <!-- Left values -->
    <div class="PWS_left">
        <div class="PWS_div_left" style="border-right-color: <?php echo $color; ?>;">Principal<br><b><?php echo $primary_pol; ?></b></div>
        <div class="PWS_div_left" style="border-right-color: #01a4b4;">Ozó (O3)<br><b><?php echo ($o3 !== null) ? $o3 : '--'; ?></b><?php if ($o3 !== null) echo ' &micro;g/m&sup3;'; ?></div>
        <div class="PWS_div_left" style="border-right-color: #9aba2f;">Diòxid N (NO2)<br><b><?php echo ($no2 !== null) ? $no2 : '--'; ?></b><?php if ($no2 !== null) echo ' &micro;g/m&sup3;'; ?></div>
    </div>

    <!-- Middle Dial & AQI -->
    <div class="PWS_middle">
        <div style="margin-top: 8px;">
            <div style="font-size: 12.5px; margin-bottom: 4px; color: #a0aec0; font-weight: 600;">
                Índex AQI (EPA)
            </div>
            <?php if ($is_available): ?>
                <div style="width: 66px; height: 66px; margin: 0 auto; background: rgba(0, 0, 0, 0.4); border: 3px solid <?php echo $color; ?>; border-radius: 50%; display: flex; flex-direction: column; justify-content: center; align-items: center; box-shadow: 0 0 12px rgba(241, 196, 15, 0.3);">
                    <span style="font-size: 24px; font-weight: 800; color: <?php echo $color; ?>; line-height: 1;"><?php echo $aqi; ?></span>
                </div>
                <div style="margin-top: 8px;">
                    <span style="background: <?php echo $color; ?>; color: #000; font-weight: 800; font-size: 12px; padding: 2px 10px; border-radius: 4px; text-transform: uppercase;">
                        <?php echo $category; ?>
                    </span>
                </div>
            <?php else: ?>
                <div style="width: 66px; height: 66px; margin: 0 auto; background: rgba(0, 0, 0, 0.4); border: 3px solid #64748b; border-radius: 50%; display: flex; flex-direction: column; justify-content: center; align-items: center; box-shadow: none;">
                    <span style="font-size: 22px; font-weight: 800; color: #94a3b8; line-height: 1;">--</span>
                </div>
                <div style="margin-top: 8px;">
                    <span style="background: rgba(100, 116, 139, 0.25); border: 1px solid #64748b; color: #cbd5e1; font-weight: 700; font-size: 11px; padding: 3px 8px; border-radius: 4px; display: inline-block; line-height: 1.25;">
                        Sense dades temporalment
                    </span>
                </div>
            <?php endif; ?>
        </div>
    </div>

    <!-- Right values -->
    <div class="PWS_right">
        <div class="PWS_div_right" style="border-left-color: <?php echo $color; ?>;">PM2.5<br><b><?php echo ($pm25 !== null) ? $pm25 : '--'; ?></b><?php if ($pm25 !== null) echo ' &micro;g/m&sup3;'; ?></div>
        <div class="PWS_div_right" style="border-left-color: #01a4b4;">PM10<br><b><?php echo ($pm10 !== null) ? $pm10 : '--'; ?></b><?php if ($pm10 !== null) echo ' &micro;g/m&sup3;'; ?></div>
        <?php if ($is_available): ?>
            <div class="PWS_div_right" style="border-left-color: #27ae60;">Sallent<br><b style="color: #00ff66;">Copernicus</b></div>
        <?php else: ?>
            <div class="PWS_div_right" style="border-left-color: #64748b;">Sallent<br><b style="color: #94a3b8;">No disponible</b></div>
        <?php endif; ?>
    </div>
</div>
<div class="PWS_module_footer">
    <a href="https://weather.com/ca-AD/es/barcelona/city/sallent/air-quality" target="_blank"><svg viewBox="0 0 32 32" width="12" height="10" fill="none" stroke="currentcolor" stroke-linecap="round" stroke-linejoin="round" stroke-width="10%"><path d="M14 9 L3 9 3 29 23 29 23 18 M18 4 L28 4 28 14 M28 4 L14 18"></path></svg> Dades Weather.com Sallent</a>
</div>
