from datetime import datetime, timedelta, timezone
import numpy as np
import pandas as pd
from sqlalchemy.orm import Session

from backend.models import (
    HistoricalOccupancy,
    OccupancyRecord,
    ParkingFloor,
    ParkingLot,
    ParkingSpace,
    ParkingZone,
)
from backend.pipeline import run_data_pipeline

GREATER_NOIDA_LOTS = [
    {
        "name": "Pari Chowk Metro Transit Plaza",
        "address": "Pari Chowk Roundabout, Sector Omega II, Greater Noida",
        "area": "Pari Chowk",
        "lot_type": "transit",
        "latitude": 28.4671,
        "longitude": 77.5138,
        "capacity": 240,
        "price_per_hour": 30.0,
        "supported_vehicles": "both",
        "opening_time": "05:00",
        "closing_time": "23:30",
        "is_24_hours": False,
    },
    {
        "name": "The Grand Venice Mall Basement",
        "address": "Plot SH-3, Site IV, Near Pari Chowk, Greater Noida",
        "area": "Site IV",
        "lot_type": "mall",
        "latitude": 28.4583,
        "longitude": 77.5276,
        "capacity": 300,
        "price_per_hour": 50.0,
        "supported_vehicles": "both",
        "opening_time": "10:00",
        "closing_time": "23:00",
        "is_24_hours": False,
    },
    {
        "name": "Alpha 1 Commercial Belt Lot",
        "address": "Alpha 1 Commercial Market, Block C, Greater Noida",
        "area": "Alpha 1",
        "lot_type": "market",
        "latitude": 28.4744,
        "longitude": 77.5039,
        "capacity": 120,
        "price_per_hour": 20.0,
        "supported_vehicles": "both",
        "opening_time": "07:00",
        "closing_time": "22:30",
        "is_24_hours": False,
    },
    {
        "name": "Alpha 1 Metro Station Two-Wheeler Bay",
        "address": "Alpha 1 Metro Gate 2, Greater Noida",
        "area": "Alpha 1",
        "lot_type": "transit",
        "latitude": 28.4768,
        "longitude": 77.5064,
        "capacity": 95,
        "price_per_hour": 10.0,
        "supported_vehicles": "bike",
        "opening_time": "05:30",
        "closing_time": "23:00",
        "is_24_hours": False,
    },
    {
        "name": "Omaxe Connaught Place Parking",
        "address": "Beta 2, H Block, Omaxe CP, Greater Noida",
        "area": "Beta 2",
        "lot_type": "mall",
        "latitude": 28.4819,
        "longitude": 77.5158,
        "capacity": 260,
        "price_per_hour": 40.0,
        "supported_vehicles": "both",
        "opening_time": "09:30",
        "closing_time": "23:00",
        "is_24_hours": False,
    },
    {
        "name": "Jagat Farm Market Surface Lot",
        "address": "Jagat Farm Main Market, Gamma 1, Greater Noida",
        "area": "Gamma 1",
        "lot_type": "market",
        "latitude": 28.4832,
        "longitude": 77.5015,
        "capacity": 85,
        "price_per_hour": 20.0,
        "supported_vehicles": "both",
        "opening_time": "08:00",
        "closing_time": "22:00",
        "is_24_hours": False,
    },
    {
        "name": "India Expo Centre & Mart Gate 1",
        "address": "Plot 25-29, Knowledge Park II, Greater Noida",
        "area": "Knowledge Park II",
        "lot_type": "office",
        "latitude": 28.4622,
        "longitude": 77.4956,
        "capacity": 280,
        "price_per_hour": 60.0,
        "supported_vehicles": "car",
        "opening_time": "00:00",
        "closing_time": "24:00",
        "is_24_hours": True,
    },
    {
        "name": "Knowledge Park II Metro Commuter Lot",
        "address": "Knowledge Park II Metro Station, Greater Noida",
        "area": "Knowledge Park II",
        "lot_type": "transit",
        "latitude": 28.4601,
        "longitude": 77.4999,
        "capacity": 150,
        "price_per_hour": 20.0,
        "supported_vehicles": "both",
        "opening_time": "00:00",
        "closing_time": "24:00",
        "is_24_hours": True,
    },
    {
        "name": "Stellar IT Park Multi-Level Car Deck",
        "address": "Plot 12, Knowledge Park III, Greater Noida",
        "area": "Knowledge Park III",
        "lot_type": "office",
        "latitude": 28.4721,
        "longitude": 77.4841,
        "capacity": 210,
        "price_per_hour": 45.0,
        "supported_vehicles": "car",
        "opening_time": "06:30",
        "closing_time": "22:00",
        "is_24_hours": False,
    },
    {
        "name": "Sharda Campus Academic Gate Bay",
        "address": "Plot 32-34, Knowledge Park III, Greater Noida",
        "area": "Knowledge Park III",
        "lot_type": "campus",
        "latitude": 28.4737,
        "longitude": 77.4822,
        "capacity": 140,
        "price_per_hour": 15.0,
        "supported_vehicles": "both",
        "opening_time": "07:00",
        "closing_time": "20:30",
        "is_24_hours": False,
    },
    {
        "name": "Ansal Plaza Mall Forecourt",
        "address": "Site IV, Pari Chowk Extension, Greater Noida",
        "area": "Pari Chowk",
        "lot_type": "mall",
        "latitude": 28.4639,
        "longitude": 77.5194,
        "capacity": 190,
        "price_per_hour": 35.0,
        "supported_vehicles": "both",
        "opening_time": "10:00",
        "closing_time": "22:30",
        "is_24_hours": False,
    },
    {
        "name": "Beta 1 Sector Shopping Square",
        "address": "Beta 1 Main Market Road, Greater Noida",
        "area": "Beta 1",
        "lot_type": "market",
        "latitude": 28.4779,
        "longitude": 77.5117,
        "capacity": 65,
        "price_per_hour": 15.0,
        "supported_vehicles": "both",
        "opening_time": "08:00",
        "closing_time": "22:00",
        "is_24_hours": False,
    },
    {
        "name": "Alpha 2 Commercial Hub Lot",
        "address": "Alpha 2 Sector Market, Near Gol Chakkar, Greater Noida",
        "area": "Alpha 2",
        "lot_type": "market",
        "latitude": 28.4728,
        "longitude": 77.5162,
        "capacity": 90,
        "price_per_hour": 25.0,
        "supported_vehicles": "both",
        "opening_time": "07:30",
        "closing_time": "22:00",
        "is_24_hours": False,
    },
    {
        "name": "Delta 1 Metro Park & Ride",
        "address": "Delta 1 Metro Station, Surajpur-Kasna Road, Greater Noida",
        "area": "Delta 1",
        "lot_type": "transit",
        "latitude": 28.4867,
        "longitude": 77.5236,
        "capacity": 160,
        "price_per_hour": 20.0,
        "supported_vehicles": "both",
        "opening_time": "00:00",
        "closing_time": "24:00",
        "is_24_hours": True,
    },
    {
        "name": "Surajpur District Complex Visitor Lot",
        "address": "Collectorate Road, Surajpur, Greater Noida",
        "area": "Surajpur",
        "lot_type": "office",
        "latitude": 28.5082,
        "longitude": 77.4889,
        "capacity": 130,
        "price_per_hour": 20.0,
        "supported_vehicles": "both",
        "opening_time": "08:00",
        "closing_time": "19:30",
        "is_24_hours": False,
    },
    {
        "name": "Galgotias Innovation Hub Bike Stand",
        "address": "Knowledge Park II North Wing, Greater Noida",
        "area": "Knowledge Park II",
        "lot_type": "campus",
        "latitude": 28.4659,
        "longitude": 77.4927,
        "capacity": 70,
        "price_per_hour": 10.0,
        "supported_vehicles": "bike",
        "opening_time": "07:30",
        "closing_time": "20:00",
        "is_24_hours": False,
    },
    {
        "name": "MSX Mall Commercial Plaza",
        "address": "Swarn Nagari, Sector Alpha II Road, Greater Noida",
        "area": "Swarn Nagari",
        "lot_type": "mall",
        "latitude": 28.4685,
        "longitude": 77.5284,
        "capacity": 175,
        "price_per_hour": 40.0,
        "supported_vehicles": "car",
        "opening_time": "09:30",
        "closing_time": "23:00",
        "is_24_hours": False,
    },
    {
        "name": "Jaypee Greens Sector Pi Plaza",
        "address": "Sector Pi-1, Near Eldeco Green Meadows, Greater Noida",
        "area": "Sector Pi",
        "lot_type": "market",
        "latitude": 28.4596,
        "longitude": 77.5372,
        "capacity": 45,
        "price_per_hour": 30.0,
        "supported_vehicles": "both",
        "opening_time": "00:00",
        "closing_time": "24:00",
        "is_24_hours": True,
    },
]


def _gaussian_bump(hours: np.ndarray, center: float, width: float, amplitude: float) -> np.ndarray:
    return amplitude * np.exp(-0.5 * ((hours - center) / width) ** 2)


def _generate_lot_occupancy_curve(
    lot_type: str,
    capacity: int,
    timestamps: pd.DatetimeIndex,
    rng: np.random.Generator,
    opening_time: str,
    closing_time: str,
    is_24_hours: bool,
) -> np.ndarray:
    hours = timestamps.hour + timestamps.minute / 60.0
    dow = timestamps.dayofweek
    is_weekend = (dow >= 5).astype(float)
    is_weekday = 1.0 - is_weekend

    base = np.full(len(timestamps), 0.14)

    if lot_type == "office":
        weekday_curve = (
            _gaussian_bump(hours, 11.2, 2.2, 0.56)
            + _gaussian_bump(hours, 15.5, 2.5, 0.52)
        )
        weekend_curve = _gaussian_bump(hours, 14.0, 3.0, 0.14)
        rate = base + is_weekday * weekday_curve + is_weekend * weekend_curve
    elif lot_type == "mall":
        weekday_curve = (
            _gaussian_bump(hours, 14.0, 2.2, 0.30)
            + _gaussian_bump(hours, 19.5, 2.0, 0.52)
        )
        weekend_curve = (
            _gaussian_bump(hours, 14.5, 2.5, 0.52)
            + _gaussian_bump(hours, 19.8, 2.2, 0.68)
        )
        rate = base + is_weekday * weekday_curve + is_weekend * weekend_curve
    elif lot_type == "market":
        weekday_curve = (
            _gaussian_bump(hours, 11.5, 1.8, 0.42)
            + _gaussian_bump(hours, 18.8, 1.9, 0.60)
        )
        weekend_curve = (
            _gaussian_bump(hours, 12.0, 2.0, 0.54)
            + _gaussian_bump(hours, 19.0, 2.0, 0.66)
        )
        rate = base + is_weekday * weekday_curve + is_weekend * weekend_curve
    elif lot_type == "transit":
        weekday_curve = (
            _gaussian_bump(hours, 9.2, 1.6, 0.65)
            + _gaussian_bump(hours, 14.0, 3.0, 0.50)
            + _gaussian_bump(hours, 18.5, 1.7, 0.58)
        )
        weekend_curve = _gaussian_bump(hours, 13.5, 3.5, 0.35)
        rate = 0.16 + is_weekday * weekday_curve + is_weekend * weekend_curve
    else:  # campus
        weekday_curve = (
            _gaussian_bump(hours, 10.5, 2.1, 0.62)
            + _gaussian_bump(hours, 14.5, 2.0, 0.48)
        )
        is_saturday = (dow == 5).astype(float)
        sat_curve = _gaussian_bump(hours, 11.5, 2.5, 0.30)
        rate = 0.08 + is_weekday * weekday_curve + is_saturday * sat_curve

    # Smooth day-to-day variation + short-horizon autocorrelated noise
    noise = rng.normal(0.0, 0.045, size=len(timestamps))
    rate = np.clip(rate + noise, 0.03, 0.98)

    # Reduce occupancy sharply outside opening hours for non-24h lots
    if not is_24_hours:
        open_h = int(opening_time.split(":")[0]) + int(opening_time.split(":")[1]) / 60.0
        close_h = int(closing_time.split(":")[0]) + int(closing_time.split(":")[1]) / 60.0
        closed_mask = (hours < open_h) | (hours > close_h)
        rate = np.where(closed_mask, np.clip(rng.normal(0.03, 0.015, size=len(timestamps)), 0.0, 0.08), rate)

    return np.round(rate * capacity).astype(int)


def seed_greater_noida_data(db: Session, force: bool = False) -> dict:
    existing_count = db.query(ParkingLot).count()
    if existing_count > 0 and not force:
        numbered_seed = seed_numbered_spaces_for_seeded_facilities(db)
        hist_count = db.query(HistoricalOccupancy).count()
        if hist_count > 0:
            return {
                "seeded": False,
                "message": "Database already seeded with Greater Noida parking lots.",
                "lots_count": existing_count,
                "historical_count": hist_count,
                "numbered_spaces_seed": numbered_seed,
            }
        raw_count = db.query(OccupancyRecord).count()
        if raw_count > 0:
            pipeline_result = run_data_pipeline(db, reprocess_all=True)
            return {
                "seeded": False,
                "recovered_pipeline": True,
                "lots_count": existing_count,
                "pipeline_result": pipeline_result,
                "numbered_spaces_seed": numbered_seed,
            }
        force = True

    if force:
        db.query(HistoricalOccupancy).delete()
        db.query(OccupancyRecord).delete()
        db.query(ParkingLot).delete()
        db.commit()

    lots = []
    for lot_data in GREATER_NOIDA_LOTS:
        enriched_lot = {
            **lot_data,
            "bookable_capacity": lot_data.get(
                "bookable_capacity",
                max(10, int(round(lot_data["capacity"] * 0.35))),
            ),
        }
        lot = ParkingLot(**enriched_lot)
        db.add(lot)
        lots.append(lot)
    db.commit()
    for lot in lots:
        db.refresh(lot)

    # Generate 6 weeks (42 days) at 15-minute intervals ending at current 15-min mark
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    end_ts = pd.Timestamp(now).floor("15min")
    start_ts = end_ts - pd.Timedelta(days=42) + pd.Timedelta(minutes=15)
    timestamps = pd.date_range(start=start_ts, end=end_ts, freq="15min")

    rng = np.random.default_rng(42)
    raw_mappings = []

    for lot in lots:
        occupied_arr = _generate_lot_occupancy_curve(
            lot_type=lot.lot_type,
            capacity=lot.capacity,
            timestamps=timestamps,
            rng=rng,
            opening_time=lot.opening_time,
            closing_time=lot.closing_time,
            is_24_hours=lot.is_24_hours,
        )
        ts_py = [t.to_pydatetime() for t in timestamps]
        for idx, (ts_val, occ_val) in enumerate(zip(ts_py, occupied_arr)):
            # Introduce a small deterministic set of missing values (0.2%) so the pipeline demonstrates real imputation
            is_missing = (idx % 503 == 0) and (lot.id % 3 == 0)
            raw_mappings.append(
                {
                    "lot_id": lot.id,
                    "timestamp": ts_val,
                    "occupied_slots": None if is_missing else int(occ_val),
                    "capacity_snapshot": lot.capacity,
                    "occupancy_rate": None if is_missing else round(float(occ_val) / lot.capacity, 4),
                    "source_type": "simulated",
                    "is_processed": False,
                    "created_at": now,
                }
            )

    # Bulk insert in chunks
    chunk_size = 5000
    for start in range(0, len(raw_mappings), chunk_size):
        db.bulk_insert_mappings(OccupancyRecord, raw_mappings[start : start + chunk_size])
    db.commit()

    pipeline_result = run_data_pipeline(db, reprocess_all=False)
    numbered_seed = seed_numbered_spaces_for_seeded_facilities(db)

    return {
        "seeded": True,
        "lots_count": len(lots),
        "raw_simulated_records_created": len(raw_mappings),
        "pipeline_result": pipeline_result,
        "numbered_spaces_seed": numbered_seed,
    }


MULTI_LEVEL_SEED_SPECS = [
    {
        "lot_name": "The Grand Venice Mall Basement",
        "floors": [
            {
                "name": "Ground Floor",
                "floor_code": "GF",
                "level_order": 0,
                "description": "Direct mall atrium and express arrival bays",
                "entrance_gate": "Main Atrium Gate",
                "zones": [
                    {
                        "name": "EV & Express Car Zone",
                        "zone_code": "GF-CAR",
                        "total_capacity": 40,
                        "bookable_capacity": 35,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 60.0,
                        "walking_distance_m": 60,
                        "entrance_name": "Main Atrium Gate",
                        "exit_name": "East Exit Ramp",
                        "bays": [
                            {"prefix": "P", "start": 1, "count": 8, "pad": 2, "row_label": "Row A", "vehicle_type": "car", "maintenance_codes": {"P08"}},
                            {"prefix": "P", "start": 9, "count": 4, "pad": 2, "row_label": "Row B", "vehicle_type": "car"},
                        ],
                    },
                    {
                        "name": "Two-Wheeler Express Bay",
                        "zone_code": "GF-BIKE",
                        "total_capacity": 25,
                        "bookable_capacity": 15,
                        "supported_vehicles": "bike",
                        "price_per_hour_override": 25.0,
                        "walking_distance_m": 45,
                        "entrance_name": "Main Atrium Gate",
                        "exit_name": "North Gate Exit",
                        "bays": [
                            {"prefix": "B", "start": 1, "count": 6, "pad": 2, "row_label": "Row B1", "vehicle_type": "bike"},
                        ],
                    },
                ],
            },
            {
                "name": "First Floor",
                "floor_code": "F1",
                "level_order": 1,
                "description": "Covered family & retail mall deck",
                "entrance_gate": "South Lift Lobby",
                "zones": [
                    {
                        "name": "Standard Mall Parking",
                        "zone_code": "F1-STD",
                        "total_capacity": 60,
                        "bookable_capacity": 35,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 50.0,
                        "walking_distance_m": 120,
                        "entrance_name": "South Lift Lobby",
                        "exit_name": "South Ramp",
                        "bays": [
                            {"prefix": "P", "start": 13, "count": 8, "pad": 2, "row_label": "Row C", "vehicle_type": "car"},
                        ],
                    },
                ],
            },
            {
                "name": "Second Floor",
                "floor_code": "F2",
                "level_order": 2,
                "description": "Upper deck near food court escalators",
                "entrance_gate": "Food Court Escalator",
                "zones": [
                    {
                        "name": "Upper Deck Value Zone",
                        "zone_code": "F2-VAL",
                        "total_capacity": 45,
                        "bookable_capacity": 20,
                        "supported_vehicles": "both",
                        "price_per_hour_override": 40.0,
                        "walking_distance_m": 180,
                        "entrance_name": "Food Court Escalator",
                        "exit_name": "West Exit Spiral",
                        "bays": [
                            {"prefix": "P", "start": 21, "count": 6, "pad": 2, "row_label": "Row D", "vehicle_type": "both"},
                        ],
                    },
                ],
            },
        ],
    },
    {
        "lot_name": "Omaxe Connaught Place Parking",
        "floors": [
            {
                "name": "Ground Floor",
                "floor_code": "GF",
                "level_order": 0,
                "description": "Central plaza surface & front arcade bays",
                "entrance_gate": "Central Plaza Gate",
                "zones": [
                    {
                        "name": "Plaza Front Car Bays",
                        "zone_code": "GF-CAR",
                        "total_capacity": 45,
                        "bookable_capacity": 35,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 45.0,
                        "walking_distance_m": 50,
                        "entrance_name": "Central Plaza Gate",
                        "exit_name": "Beta 2 Exit",
                        "bays": [
                            {"prefix": "P", "start": 1, "count": 8, "pad": 2, "row_label": "Row A", "vehicle_type": "car"},
                        ],
                    },
                    {
                        "name": "Scooter & Bike Porch",
                        "zone_code": "GF-BIKE",
                        "total_capacity": 25,
                        "bookable_capacity": 16,
                        "supported_vehicles": "bike",
                        "price_per_hour_override": 20.0,
                        "walking_distance_m": 40,
                        "entrance_name": "Central Plaza Gate",
                        "exit_name": "Arcade Side Gate",
                        "bays": [
                            {"prefix": "B", "start": 1, "count": 6, "pad": 2, "row_label": "Row B1", "vehicle_type": "bike"},
                        ],
                    },
                ],
            },
            {
                "name": "First Floor",
                "floor_code": "F1",
                "level_order": 1,
                "description": "Shaded upper plaza deck",
                "entrance_gate": "North Ramp",
                "zones": [
                    {
                        "name": "Covered Basement Deck",
                        "zone_code": "F1-DEC",
                        "total_capacity": 55,
                        "bookable_capacity": 40,
                        "supported_vehicles": "both",
                        "price_per_hour_override": 40.0,
                        "walking_distance_m": 110,
                        "entrance_name": "North Ramp",
                        "exit_name": "South Ramp",
                        "bays": [
                            {"prefix": "P", "start": 9, "count": 8, "pad": 2, "row_label": "Row B", "vehicle_type": "both", "maintenance_codes": {"P12"}},
                        ],
                    },
                ],
            },
        ],
    },
    {
        "lot_name": "India Expo Centre & Mart Gate 1",
        "floors": [
            {
                "name": "Ground Floor",
                "floor_code": "GF",
                "level_order": 0,
                "description": "Expo Gate 1 VIP front arrival bays",
                "entrance_gate": "Expo Gate 1 VIP",
                "zones": [
                    {
                        "name": "VIP Hall Front Bays",
                        "zone_code": "GF-VIP",
                        "total_capacity": 50,
                        "bookable_capacity": 38,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 70.0,
                        "walking_distance_m": 50,
                        "entrance_name": "Expo Gate 1 VIP",
                        "exit_name": "Gate 2 Exit",
                        "bays": [
                            {"prefix": "P", "start": 1, "count": 8, "pad": 2, "row_label": "Row A", "vehicle_type": "car"},
                        ],
                    },
                ],
            },
            {
                "name": "First Floor",
                "floor_code": "F1",
                "level_order": 1,
                "description": "North Pavilion covered parking deck",
                "entrance_gate": "North Pavilion Ramp",
                "zones": [
                    {
                        "name": "Pavilion Deck North",
                        "zone_code": "F1-NTH",
                        "total_capacity": 60,
                        "bookable_capacity": 35,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 60.0,
                        "walking_distance_m": 120,
                        "entrance_name": "North Pavilion Ramp",
                        "exit_name": "Hall 3 Exit",
                        "bays": [
                            {"prefix": "P", "start": 9, "count": 8, "pad": 2, "row_label": "Row B", "vehicle_type": "car", "maintenance_codes": {"P15"}},
                        ],
                    },
                ],
            },
            {
                "name": "Second Floor",
                "floor_code": "F2",
                "level_order": 2,
                "description": "Long-stay exhibition upper deck",
                "entrance_gate": "West Tower Lift",
                "zones": [
                    {
                        "name": "Long-Stay Expo Deck",
                        "zone_code": "F2-LNG",
                        "total_capacity": 50,
                        "bookable_capacity": 25,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 50.0,
                        "walking_distance_m": 190,
                        "entrance_name": "West Tower Lift",
                        "exit_name": "West Spiral Exit",
                        "bays": [
                            {"prefix": "P", "start": 17, "count": 6, "pad": 2, "row_label": "Row C", "vehicle_type": "car"},
                        ],
                    },
                ],
            },
        ],
    },
    {
        "lot_name": "Knowledge Park II Metro Commuter Lot",
        "floors": [
            {
                "name": "Ground Floor",
                "floor_code": "GF",
                "level_order": 0,
                "description": "Metro concourse quick-access bays",
                "entrance_gate": "Metro Concourse Gate A",
                "zones": [
                    {
                        "name": "Commuter Car Bays",
                        "zone_code": "GF-CAR",
                        "total_capacity": 35,
                        "bookable_capacity": 23,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 25.0,
                        "walking_distance_m": 40,
                        "entrance_name": "Metro Concourse Gate A",
                        "exit_name": "Station Exit Road",
                        "bays": [
                            {"prefix": "P", "start": 1, "count": 8, "pad": 2, "row_label": "Row A", "vehicle_type": "car"},
                        ],
                    },
                    {
                        "name": "Metro Two-Wheeler Stand",
                        "zone_code": "GF-BIKE",
                        "total_capacity": 30,
                        "bookable_capacity": 15,
                        "supported_vehicles": "bike",
                        "price_per_hour_override": 15.0,
                        "walking_distance_m": 30,
                        "entrance_name": "Metro Concourse Gate A",
                        "exit_name": "Gate B Exit",
                        "bays": [
                            {"prefix": "B", "start": 1, "count": 6, "pad": 2, "row_label": "Row B1", "vehicle_type": "bike"},
                        ],
                    },
                ],
            },
            {
                "name": "First Floor",
                "floor_code": "F1",
                "level_order": 1,
                "description": "Covered commuter multi-level deck",
                "entrance_gate": "Overpass Deck Entry",
                "zones": [
                    {
                        "name": "Upper Commuter Deck",
                        "zone_code": "F1-UP",
                        "total_capacity": 30,
                        "bookable_capacity": 15,
                        "supported_vehicles": "both",
                        "price_per_hour_override": 20.0,
                        "walking_distance_m": 95,
                        "entrance_name": "Overpass Deck Entry",
                        "exit_name": "Station Exit Road",
                        "bays": [
                            {"prefix": "P", "start": 9, "count": 6, "pad": 2, "row_label": "Row B", "vehicle_type": "both"},
                        ],
                    },
                ],
            },
        ],
    },
    {
        "lot_name": "Stellar IT Park Multi-Level Car Deck",
        "floors": [
            {
                "name": "Ground Floor",
                "floor_code": "GF",
                "level_order": 0,
                "description": "Visitor & client reception bays",
                "entrance_gate": "Visitor Reception Gate",
                "zones": [
                    {
                        "name": "Visitor Arrival Zone",
                        "zone_code": "GF-VIS",
                        "total_capacity": 40,
                        "bookable_capacity": 28,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 50.0,
                        "walking_distance_m": 45,
                        "entrance_name": "Visitor Reception Gate",
                        "exit_name": "Main Gate Exit",
                        "bays": [
                            {"prefix": "P", "start": 1, "count": 8, "pad": 2, "row_label": "Row A", "vehicle_type": "car"},
                        ],
                    },
                ],
            },
            {
                "name": "First Floor",
                "floor_code": "F1",
                "level_order": 1,
                "description": "Executive covered deck with Tower A lift",
                "entrance_gate": "Tower A Elevator",
                "zones": [
                    {
                        "name": "Executive Deck Level 1",
                        "zone_code": "F1-EX1",
                        "total_capacity": 45,
                        "bookable_capacity": 26,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 45.0,
                        "walking_distance_m": 90,
                        "entrance_name": "Tower A Elevator",
                        "exit_name": "North Ramp Exit",
                        "bays": [
                            {"prefix": "P", "start": 9, "count": 8, "pad": 2, "row_label": "Row B", "vehicle_type": "car"},
                        ],
                    },
                ],
            },
            {
                "name": "Second Floor",
                "floor_code": "F2",
                "level_order": 2,
                "description": "All-day commuter deck via Tower B skywalk",
                "entrance_gate": "Tower B Skywalk",
                "zones": [
                    {
                        "name": "All-Day Deck Level 2",
                        "zone_code": "F2-ALL",
                        "total_capacity": 40,
                        "bookable_capacity": 20,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 40.0,
                        "walking_distance_m": 140,
                        "entrance_name": "Tower B Skywalk",
                        "exit_name": "South Ramp Exit",
                        "bays": [
                            {"prefix": "P", "start": 17, "count": 6, "pad": 2, "row_label": "Row C", "vehicle_type": "car"},
                        ],
                    },
                ],
            },
        ],
    },
    {
        "lot_name": "Ansal Plaza Mall Forecourt",
        "floors": [
            {
                "name": "Ground Floor",
                "floor_code": "GF",
                "level_order": 0,
                "description": "Pari Chowk front atrium bays",
                "entrance_gate": "Forecourt Main Entry",
                "zones": [
                    {
                        "name": "Front Atrium Car Zone",
                        "zone_code": "GF-CAR",
                        "total_capacity": 40,
                        "bookable_capacity": 27,
                        "supported_vehicles": "car",
                        "price_per_hour_override": 40.0,
                        "walking_distance_m": 45,
                        "entrance_name": "Forecourt Main Entry",
                        "exit_name": "East Exit Gate",
                        "bays": [
                            {"prefix": "P", "start": 1, "count": 8, "pad": 2, "row_label": "Row A", "vehicle_type": "car", "maintenance_codes": {"P07"}},
                        ],
                    },
                    {
                        "name": "Forecourt Bike Bay",
                        "zone_code": "GF-BIKE",
                        "total_capacity": 25,
                        "bookable_capacity": 15,
                        "supported_vehicles": "bike",
                        "price_per_hour_override": 20.0,
                        "walking_distance_m": 35,
                        "entrance_name": "Forecourt Main Entry",
                        "exit_name": "Side Gate Exit",
                        "bays": [
                            {"prefix": "B", "start": 1, "count": 6, "pad": 2, "row_label": "Row B1", "vehicle_type": "bike"},
                        ],
                    },
                ],
            },
            {
                "name": "First Floor",
                "floor_code": "F1",
                "level_order": 1,
                "description": "Basement Level 1 direct multiplex lift access",
                "entrance_gate": "Multiplex Lift Lobby",
                "zones": [
                    {
                        "name": "Basement Level 1 Deck",
                        "zone_code": "F1-B1",
                        "total_capacity": 45,
                        "bookable_capacity": 25,
                        "supported_vehicles": "both",
                        "price_per_hour_override": 35.0,
                        "walking_distance_m": 95,
                        "entrance_name": "Multiplex Lift Lobby",
                        "exit_name": "Service Road Exit",
                        "bays": [
                            {"prefix": "P", "start": 9, "count": 6, "pad": 2, "row_label": "Row B", "vehicle_type": "both"},
                        ],
                    },
                ],
            },
        ],
    },
]


def seed_numbered_spaces_for_seeded_facilities(db: Session) -> dict:
    lots_configured = 0
    spaces_created = 0
    for spec in MULTI_LEVEL_SEED_SPECS:
        lot = (
            db.query(ParkingLot)
            .filter(ParkingLot.name == spec["lot_name"], ParkingLot.owner_id.is_(None))
            .order_by(ParkingLot.id.asc())
            .first()
        )
        if not lot:
            continue
        if (
            db.query(ParkingFloor.id).filter(ParkingFloor.lot_id == lot.id).first() is not None
            or db.query(ParkingZone.id).filter(ParkingZone.lot_id == lot.id).first() is not None
            or db.query(ParkingSpace.id).filter(ParkingSpace.lot_id == lot.id).first() is not None
        ):
            continue

        display_order = 1
        for fl_spec in spec["floors"]:
            fl = ParkingFloor(
                lot_id=lot.id,
                name=fl_spec["name"],
                floor_code=fl_spec["floor_code"],
                level_order=fl_spec["level_order"],
                description=fl_spec["description"],
                entrance_gate=fl_spec["entrance_gate"],
                is_active=True,
            )
            db.add(fl)
            db.flush()

            for zn_spec in fl_spec["zones"]:
                zn = ParkingZone(
                    lot_id=lot.id,
                    floor_id=fl.id,
                    name=zn_spec["name"],
                    zone_code=zn_spec["zone_code"],
                    total_capacity=zn_spec["total_capacity"],
                    bookable_capacity=zn_spec["bookable_capacity"],
                    supported_vehicles=zn_spec["supported_vehicles"],
                    price_per_hour_override=zn_spec["price_per_hour_override"],
                    is_active=True,
                    availability_status="available",
                    entrance_name=zn_spec["entrance_name"],
                    exit_name=zn_spec["exit_name"],
                    walking_distance_m=zn_spec["walking_distance_m"],
                )
                db.add(zn)
                db.flush()

                for batch in zn_spec["bays"]:
                    maint_codes = set(batch.get("maintenance_codes") or [])
                    for idx in range(batch["count"]):
                        num = batch["start"] + idx
                        code = f"{batch['prefix']}{str(num).zfill(batch.get('pad', 2))}"
                        sp = ParkingSpace(
                            lot_id=lot.id,
                            floor_id=fl.id,
                            zone_id=zn.id,
                            space_code=code,
                            row_label=batch.get("row_label"),
                            display_order=display_order,
                            vehicle_type=batch.get("vehicle_type") or zn_spec["supported_vehicles"],
                            price_per_hour_override=None,
                            is_active=True,
                            availability_status="maintenance" if code in maint_codes else "available",
                        )
                        db.add(sp)
                        display_order += 1
                        spaces_created += 1
        lots_configured += 1

    if lots_configured > 0:
        db.commit()
    return {"lots_configured": lots_configured, "spaces_created": spaces_created}

