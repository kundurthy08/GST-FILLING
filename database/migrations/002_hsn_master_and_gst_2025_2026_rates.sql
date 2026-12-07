-- Migration 002: Comprehensive India GST HSN/SAC Master + GST 2.0 (2025-2026) Rate Revisions
-- Implements:
--   1. CBIC Notification No. 09/2025-Central Tax (Rate) & 02/2025-Compensation Cess (Rate) (eff. 2025-09-22)
--      - Cement & Clinker (HSN 2523): 28% -> 18%
--      - Coal & Solid Fuels (HSN 2701): 5% + Rs 400/MT Cess -> 18% + Rs 0 Cess
--      - Packaging Cartons (HSN 4819), Solar Equipment (85414300), etc.: 12% -> 5%
--      - Small Cars/2W <=350cc & Consumer Electronics (8415, 8528, 870321, 871120): 28% -> 18%
--      - Demerit / Luxury Slab (870323, 871130, 22021010): 28%+Cess -> 40%
--      - Individual Life & Health Insurance (997132): 18% -> 0%
--   2. CBIC Notification No. 02/2026 to 10/2026-Central Tax (Rate) (57th GST Council, eff. 2026-11-01)
--      - Retreaded Tractor Tyres (40121990): 18% -> 5%
--   3. Comprehensive multi-sector HSN & SAC directory across Chapters 04 to 99.

-- Step 1: Close out superseded 2017 v1 tax rates effective 2025-09-21
UPDATE tax_rates
SET effective_to = '2025-09-21'
WHERE hsn_code IN ('25232910', '25232930', '25231000', '25239010', '27011200')
  AND version = 1
  AND effective_to IS NULL;

-- Step 2: Expand HSN & SAC Master across major Indian GST Chapters (Goods & Services)
INSERT OR IGNORE INTO hsn_master (hsn_code, description, chapter, supply_type, approved_uqc, cement_category) VALUES
  -- Chapter 25-27: Cement, Minerals, Fuels & Energy
  ('25232100', 'White Cement (whether or not artificially coloured)', '25', 'Goods', 'MTS', 'Other Cement'),
  ('25239090', 'Aluminous & Other Hydraulic Cements', '25', 'Goods', 'MTS', 'Other Cement'),
  ('25210010', 'Limestone Flux & Calcareous Stone for Cement', '25', 'Goods', 'MTS', 'Raw Material'),
  ('25171010', 'Crushed Stone, Gravel & Aggregates', '25', 'Goods', 'MTS', 'Raw Material'),
  ('25051011', 'Silica Sand & Quartz Sand', '25', 'Goods', 'MTS', 'Raw Material'),
  ('26180000', 'Granulated Slag (Iron/Steel Industry By-product)', '26', 'Goods', 'MTS', 'Raw Material'),
  ('27011100', 'Anthracite Coal', '27', 'Goods', 'MTS', 'Coal & Fuel'),
  ('27011910', 'Coking Coal', '27', 'Goods', 'MTS', 'Coal & Fuel'),
  ('27011920', 'Steam Coal', '27', 'Goods', 'MTS', 'Coal & Fuel'),
  ('27011990', 'Other Coal & Briquettes / Solid Fuels', '27', 'Goods', 'MTS', 'Coal & Fuel'),
  ('27040010', 'Metallurgical Coke & Semi-Coke of Coal', '27', 'Goods', 'MTS', 'Coal & Fuel'),
  ('27101990', 'Industrial Lubricants, Furnace Oil & Grease', '27', 'Goods', 'LTR', 'Coal & Fuel'),
  ('27111900', 'Liquefied Petroleum Gas (LPG - Industrial/Commercial)', '27', 'Goods', 'KGS', 'Coal & Fuel'),
  ('27131190', 'Petroleum Coke (Petcoke - Uncalcined)', '27', 'Goods', 'MTS', 'Coal & Fuel'),

  -- Chapter 04-24: Food, Agriculture & Beverages
  ('04011000', 'Fresh & UHT Milk (Unprocessed / Essential)', '04', 'Goods', 'LTR', 'General'),
  ('10019910', 'Wheat (Unbranded / Essential Grain)', '10', 'Goods', 'KGS', 'General'),
  ('10063020', 'Basmati & Pre-packaged Rice (<= 25 kg)', '10', 'Goods', 'KGS', 'General'),
  ('15119020', 'Refined Edible Vegetable Oil', '15', 'Goods', 'LTR', 'General'),
  ('17019990', 'Refined Cane Sugar', '17', 'Goods', 'KGS', 'General'),
  ('21069099', 'Packaged Food Preparations & Nutraceuticals', '21', 'Goods', 'KGS', 'General'),
  ('22011010', 'Packaged Mineral & Drinking Water', '22', 'Goods', 'LTR', 'General'),
  ('22021010', 'Aerated / Carbonated & Caffeinated Beverages', '22', 'Goods', 'LTR', 'General'),

  -- Chapter 28-38: Chemicals, Pharma, Fertilizers & Paints
  ('28151110', 'Sodium Hydroxide (Caustic Soda Solid)', '28', 'Goods', 'KGS', 'Raw Material'),
  ('30049099', 'Pharmaceutical Formulations & Medicines', '30', 'Goods', 'NOS', 'General'),
  ('31021000', 'Urea & Agricultural Fertilizers', '31', 'Goods', 'MTS', 'General'),
  ('32089090', 'Industrial Paints, Primers & Coatings', '32', 'Goods', 'LTR', 'General'),
  ('34011190', 'Soaps, Detergents & Personal Care Bars', '34', 'Goods', 'KGS', 'General'),
  ('38244010', 'Cement & Concrete Admixtures / Additives', '38', 'Goods', 'KGS', 'Raw Material'),
  ('38245010', 'Ready-Mix Concrete (RMC)', '38', 'Goods', 'CBM', 'Other Cement'),

  -- Chapter 39-40: Plastics, Packaging & Rubber
  ('39159090', 'Plastic Waste, Parings & Scrap', '39', 'Goods', 'KGS', 'Scrap'),
  ('39172390', 'PVC / HDPE Pipes & Fittings', '39', 'Goods', 'MTR', 'General'),
  ('39233090', 'Plastic Bottles, Carboys & Drums', '39', 'Goods', 'NOS', 'Packing Material'),
  ('40040000', 'Waste, Parings & Scrap of Rubber / Used Tyres', '40', 'Goods', 'KGS', 'Scrap'),
  ('40101290', 'Industrial Rubber Conveyor Belts', '40', 'Goods', 'MTR', 'Capital Goods'),
  ('40112010', 'Heavy Truck & Bus Radial Pneumatic Tyres', '40', 'Goods', 'NOS', 'General'),
  ('40121990', 'Retreaded Pneumatic Tyres (Tractor / Agricultural)', '40', 'Goods', 'NOS', 'General'),

  -- Chapter 44-49: Timber, Paper & Packaging Cartons
  ('44123990', 'Plywood, Veneered Panels & Laminated Wood', '44', 'Goods', 'SQM', 'General'),
  ('48025690', 'Printing & Writing Paper / Office Stationery', '48', 'Goods', 'KGS', 'General'),
  ('48191010', 'Corrugated Paper & Paperboard Cartons/Boxes', '48', 'Goods', 'NOS', 'Packing Material'),
  ('48192020', 'Folding Paperboard Cartons & Cases', '48', 'Goods', 'NOS', 'Packing Material'),
  ('48194000', 'Multi-wall Paper Sacks & Kraft Packing Bags', '48', 'Goods', 'NOS', 'Packing Material'),
  ('49011010', 'Printed Books, Brochures & Educational Texts', '49', 'Goods', 'NOS', 'General'),

  -- Chapter 50-64: Textiles, Jumbo Bags & Footwear
  ('52081190', 'Woven Cotton Fabrics', '52', 'Goods', 'MTR', 'General'),
  ('61091000', 'Knitted Cotton T-Shirts & Garments', '61', 'Goods', 'NOS', 'General'),
  ('63053200', 'Flexible Intermediate Bulk Containers (FIBC Jumbo Bags)', '63', 'Goods', 'NOS', 'Packing Material'),
  ('64039990', 'Industrial Safety Shoes & Footwear', '64', 'Goods', 'PRS', 'General'),

  -- Chapter 68-70: Construction Materials, Tiles & Glass
  ('68101110', 'Precast Concrete Blocks, Bricks & Pavers', '68', 'Goods', 'NOS', 'General'),
  ('68118200', 'Fibre Cement Corrugated Sheets', '68', 'Goods', 'NOS', 'General'),
  ('69021010', 'Refractory Magnesite Kiln Bricks', '69', 'Goods', 'MTS', 'Capital Goods'),
  ('69072100', 'Vitrified & Ceramic Wall/Floor Tiles', '69', 'Goods', 'SQM', 'General'),
  ('70052990', 'Architectural Float & Toughened Glass', '70', 'Goods', 'SQM', 'General'),

  -- Chapter 72-83: Iron, Steel, Aluminium & Metal Scrap
  ('72083990', 'Hot-Rolled Steel Coils & Plates', '72', 'Goods', 'MTS', 'General'),
  ('72104900', 'Galvanized & Colour-Coated Steel Sheets', '72', 'Goods', 'MTS', 'General'),
  ('72142090', 'TMT Steel Reinforcement Bars & Rods', '72', 'Goods', 'MTS', 'General'),
  ('73063090', 'Welded Iron & Steel Pipes / Hollow Sections', '73', 'Goods', 'MTS', 'General'),
  ('73269099', 'Forged Steel Grinding Media Balls & Liners', '73', 'Goods', 'MTS', 'Capital Goods'),
  ('74040012', 'Copper Waste & Scrap', '74', 'Goods', 'KGS', 'Scrap'),
  ('76020010', 'Aluminium Waste & Scrap', '76', 'Goods', 'KGS', 'Scrap'),
  ('76101000', 'Aluminium Doors, Windows & Structural Frames', '76', 'Goods', 'KGS', 'General'),

  -- Chapter 84-85: Industrial Machinery, IT, Solar & Electronics
  ('84151010', 'Air Conditioning Machines (Split / Window AC)', '84', 'Goods', 'NOS', 'General'),
  ('84295100', 'Front-End Shovel Loaders & Earthmoving Equipment', '84', 'Goods', 'NOS', 'Capital Goods'),
  ('84713010', 'Laptops, Notebooks & Portable Computers', '84', 'Goods', 'NOS', 'General'),
  ('84715000', 'Desktop Servers & Processing Units', '84', 'Goods', 'NOS', 'General'),
  ('85015210', 'Three-Phase Industrial AC Electric Motors', '85', 'Goods', 'NOS', 'Capital Goods'),
  ('85044090', 'Static Converters, VFDs, Inverters & UPS', '85', 'Goods', 'NOS', 'Capital Goods'),
  ('85171300', 'Smartphones & Cellular Handsets', '85', 'Goods', 'NOS', 'General'),
  ('85287219', 'LED / Smart Television Sets', '85', 'Goods', 'NOS', 'General'),
  ('85414300', 'Solar Photovoltaic Modules & Panels', '85', 'Goods', 'NOS', 'Capital Goods'),
  ('85444999', 'Armoured XLPE & Insulated Electrical Cables', '85', 'Goods', 'MTR', 'Capital Goods'),
  ('85491100', 'Electrical & Electronic Waste and Scrap (E-Waste)', '85', 'Goods', 'KGS', 'Scrap'),

  -- Chapter 87 & 94: Automobiles & Furniture
  ('87032191', 'Small Passenger Cars (Petrol <= 1200cc)', '87', 'Goods', 'NOS', 'General'),
  ('87032391', 'Luxury Passenger Vehicles / SUVs (> 1500cc)', '87', 'Goods', 'NOS', 'General'),
  ('87042219', 'Commercial Goods Transport Trucks & Tippers', '87', 'Goods', 'NOS', 'Capital Goods'),
  ('87112029', 'Motorcycles & Two-Wheelers (<= 350cc)', '87', 'Goods', 'NOS', 'General'),
  ('87113020', 'Heavy Motorcycles (> 350cc)', '87', 'Goods', 'NOS', 'General'),
  ('94036000', 'Wooden Office & Commercial Furniture', '94', 'Goods', 'NOS', 'General'),

  -- Chapter 99: Standard SAC Service Codes
  ('995411', 'Commercial & Industrial Building Construction Services', '99', 'Services', 'OTH', 'Services'),
  ('995413', 'Civil Engineering & Infrastructure Works Services', '99', 'Services', 'OTH', 'Services'),
  ('996111', 'Wholesale Trade & Commission Agent Services', '99', 'Services', 'OTH', 'Services'),
  ('996311', 'Hotel & Commercial Accommodation Services (<= Rs 7,500/night)', '99', 'Services', 'OTH', 'Services'),
  ('996331', 'Restaurant, Canteen & Outdoor Catering Services', '99', 'Services', 'OTH', 'Services'),
  ('996711', 'Container & Bulk Cargo Handling / Port Services', '99', 'Services', 'OTH', 'Services'),
  ('996799', 'Logistics, Railhead Handling & Warehousing Services', '99', 'Services', 'OTH', 'Services'),
  ('997113', 'Banking, LC & Financial Transaction Services', '99', 'Services', 'OTH', 'Services'),
  ('997132', 'Individual Life & Health Insurance Services', '99', 'Services', 'OTH', 'Services'),
  ('997212', 'Commercial Real Estate & Godown Renting Services', '99', 'Services', 'OTH', 'Services'),
  ('997311', 'Industrial Machinery & Equipment Leasing Services', '99', 'Services', 'OTH', 'Services'),
  ('998221', 'Chartered Accountancy, Statutory Audit & Tax Consultancy', '99', 'Services', 'OTH', 'Services'),
  ('998313', 'IT Infrastructure & ERP Support Services', '99', 'Services', 'OTH', 'Services'),
  ('998314', 'Software Development, SaaS & Cloud Hosting Services', '99', 'Services', 'OTH', 'Services'),
  ('998361', 'Advertising, Media Buying & Brand Promotion Services', '99', 'Services', 'OTH', 'Services'),
  ('998521', 'Security, Housekeeping & Contract Manpower Services', '99', 'Services', 'OTH', 'Services'),
  ('998719', 'Industrial Plant Maintenance, Kiln Repair & AMC Services', '99', 'Services', 'OTH', 'Services'),
  ('999293', 'Corporate Technical Training & Coaching Services', '99', 'Services', 'OTH', 'Services');

-- Step 3: Revised GST 2.0 rates effective 2025-09-22 (CBIC Notification 09/2025-CT(R) & 02/2025-Comp.Cess(R))
INSERT OR IGNORE INTO tax_rates (hsn_code, cgst_bps, sgst_bps, igst_bps, cess_bps, cess_per_unit_paise, effective_from, effective_to, legal_basis, version, approval_status) VALUES
  -- Cement & Clinker: 28% -> 18% (GST 2.0)
  ('25232910', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Cement 28% -> 18%)', 2, 'Approved'),
  ('25232930', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Cement 28% -> 18%)', 2, 'Approved'),
  ('25231000', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Clinker 28% -> 18%)', 2, 'Approved'),
  ('25239010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Cement 28% -> 18%)', 2, 'Approved'),
  ('25232100', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (White Cement 28% -> 18%)', 1, 'Approved'),
  ('25239090', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Other Cements 28% -> 18%)', 1, 'Approved'),

  -- Coal & Solid Fuels: 5% + Rs 400/MT Cess -> 18% + Rs 0 Cess (GST 2.0)
  ('27011200', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notif 09/2025-CT(R) & 02/2025-Comp.Cess(R) (Coal 18%, Cess Abolished)', 2, 'Approved'),
  ('27011100', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notif 09/2025-CT(R) & 02/2025-Comp.Cess(R) (Coal 18%, Cess Nil)', 1, 'Approved'),
  ('27011910', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notif 09/2025-CT(R) & 02/2025-Comp.Cess(R) (Coking Coal 18%, Cess Nil)', 1, 'Approved'),
  ('27011920', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notif 09/2025-CT(R) & 02/2025-Comp.Cess(R) (Steam Coal 18%, Cess Nil)', 1, 'Approved'),
  ('27011990', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notif 09/2025-CT(R) & 02/2025-Comp.Cess(R) (Coal 18%, Cess Nil)', 1, 'Approved'),
  ('27040010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Coke 18%)', 1, 'Approved'),
  ('27101990', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Industrial Lubricants 18%)', 1, 'Approved'),
  ('27111900', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Industrial LPG 18%)', 1, 'Approved'),
  ('27131190', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Petcoke 18%)', 1, 'Approved'),

  -- Minerals & Slag
  ('25210010', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Limestone 5%)', 1, 'Approved'),
  ('25171010', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Stone Aggregates 5%)', 1, 'Approved'),
  ('25051011', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Silica Sand 5%)', 1, 'Approved'),
  ('26180000', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Granulated Slag 5%)', 1, 'Approved'),

  -- Food, Agri & Beverages (GST 2.0)
  ('04011000', 0, 0, 0, 0, 0, '2025-09-22', NULL, 'CBIC Notification 10/2025-CT(R) (Fresh & UHT Milk Nil Exempt)', 1, 'Approved'),
  ('10019910', 0, 0, 0, 0, 0, '2025-09-22', NULL, 'CBIC Notification 10/2025-CT(R) (Unbranded Wheat Exempt)', 1, 'Approved'),
  ('10063020', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Pre-packaged Rice 5%)', 1, 'Approved'),
  ('15119020', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Edible Oils 5%)', 1, 'Approved'),
  ('17019990', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Sugar 5%)', 1, 'Approved'),
  ('21069099', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Specified Food Preps 5%)', 1, 'Approved'),
  ('22011010', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Packaged Drinking Water 5%)', 1, 'Approved'),
  ('22021010', 2000, 2000, 4000, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch III (Aerated Beverages 40% Demerit)', 1, 'Approved'),

  -- Chemicals, Pharma, Fertilizers & Concrete
  ('28151110', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Caustic Soda 18%)', 1, 'Approved'),
  ('30049099', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Medicines 5% Merit)', 1, 'Approved'),
  ('31021000', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Fertilizers 5%)', 1, 'Approved'),
  ('32089090', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Paints & Varnishes 18%)', 1, 'Approved'),
  ('34011190', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Toilet Soaps 5% GST 2.0)', 1, 'Approved'),
  ('38244010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Concrete Additives 18%)', 1, 'Approved'),
  ('38245010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Ready-Mix Concrete 18%)', 1, 'Approved'),

  -- Plastics, Scrap & Rubber
  ('39159090', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Plastic Scrap 18% / RCM if Unreg)', 1, 'Approved'),
  ('39172390', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (PVC/HDPE Pipes 18%)', 1, 'Approved'),
  ('39233090', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Plastic Containers 18%)', 1, 'Approved'),
  ('40040000', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Rubber Scrap 18% / RCM if Unreg)', 1, 'Approved'),
  ('40101290', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Conveyor Belts 18%)', 1, 'Approved'),
  ('40112010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Pneumatic Tyres 28% -> 18%)', 1, 'Approved'),
  ('40121990', 900, 900, 1800, 0, 0, '2025-09-22', '2026-10-31', 'CBIC Notification 09/2025-CT(R) (Retreaded Tyres 18%)', 1, 'Approved'),
  ('40121990', 250, 250, 500, 0, 0, '2026-11-01', NULL, '57th GST Council / Notif 02/2026-CT(R) (Retreaded Tractor Tyres 18% -> 5%)', 2, 'Approved'),

  -- Paper, Packaging Cartons & Wood
  ('44123990', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Plywood 18%)', 1, 'Approved'),
  ('48025690', 600, 600, 1200, 0, 0, '2017-07-01', '2025-09-21', 'CBIC Notification 01/2017-CT(R) Sch II (Printing Paper 12%)', 1, 'Approved'),
  ('48025690', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Paper & Stationery 5% GST 2.0)', 2, 'Approved'),
  ('48191010', 600, 600, 1200, 0, 0, '2017-07-01', '2025-09-21', 'CBIC Notification 01/2017-CT(R) Sch II (Corrugated Cartons 12%)', 1, 'Approved'),
  ('48191010', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Corrugated Boxes 12% -> 5%)', 2, 'Approved'),
  ('48192020', 600, 600, 1200, 0, 0, '2017-07-01', '2025-09-21', 'CBIC Notification 01/2017-CT(R) Sch II (Folding Cartons 12%)', 1, 'Approved'),
  ('48192020', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Folding Cartons 12% -> 5%)', 2, 'Approved'),
  ('48194000', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Kraft Packing Sacks 5%)', 1, 'Approved'),
  ('49011010', 0, 0, 0, 0, 0, '2017-07-01', NULL, 'CBIC Notification 02/2017-CT(R) (Printed Books Exempt 0%)', 1, 'Approved'),

  -- Textiles & Footwear
  ('52081190', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Cotton Fabrics 5%)', 1, 'Approved'),
  ('61091000', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Garments <= Rs 2,500 @ 5%)', 1, 'Approved'),
  ('63053200', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (FIBC Bulk Bags 18%)', 1, 'Approved'),
  ('64039990', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch I (Footwear <= Rs 2,500 @ 5%)', 1, 'Approved'),

  -- Construction Materials & Metals
  ('68101110', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Concrete Blocks 18%)', 1, 'Approved'),
  ('68118200', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Fibre Cement Sheets 18%)', 1, 'Approved'),
  ('69021010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Refractory Bricks 18%)', 1, 'Approved'),
  ('69072100', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Ceramic & Vitrified Tiles 18%)', 1, 'Approved'),
  ('70052990', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Float Glass 18%)', 1, 'Approved'),
  ('72083990', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (HR Steel Coils 18%)', 1, 'Approved'),
  ('72104900', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Coated Steel Sheets 18%)', 1, 'Approved'),
  ('72142090', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (TMT Steel Bars 18%)', 1, 'Approved'),
  ('73063090', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Steel Pipes 18%)', 1, 'Approved'),
  ('73269099', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Grinding Media Balls 18%)', 1, 'Approved'),
  ('74040012', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Copper Scrap 18% / RCM Sec 9(3))', 1, 'Approved'),
  ('76020010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Aluminium Scrap 18% / RCM Sec 9(3))', 1, 'Approved'),
  ('76101000', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Aluminium Frames 18%)', 1, 'Approved'),

  -- Machinery, IT, Solar & Electronics (GST 2.0)
  ('84151010', 1400, 1400, 2800, 0, 0, '2017-07-01', '2025-09-21', 'CBIC Notification 01/2017-CT(R) Sch IV (Air Conditioners 28%)', 1, 'Approved'),
  ('84151010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Air Conditioners 28% -> 18%)', 2, 'Approved'),
  ('84295100', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Earthmoving Loaders 18%)', 1, 'Approved'),
  ('84713010', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Laptops & Computers 18%)', 1, 'Approved'),
  ('84715000', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Desktop Servers 18%)', 1, 'Approved'),
  ('85015210', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (AC Electric Motors 18%)', 1, 'Approved'),
  ('85044090', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Inverters & VFDs 18%)', 1, 'Approved'),
  ('85171300', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Smartphones 18%)', 1, 'Approved'),
  ('85287219', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (LED/Smart TVs -> 18%)', 1, 'Approved'),
  ('85414300', 600, 600, 1200, 0, 0, '2021-10-01', '2025-09-21', 'CBIC Notification 08/2021-CT(R) (Solar PV Modules 12%)', 1, 'Approved'),
  ('85414300', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Solar Modules 12% -> 5%)', 2, 'Approved'),
  ('85444999', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Insulated Cables 18%)', 1, 'Approved'),
  ('85491100', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (E-Waste & Scrap 18%)', 1, 'Approved'),

  -- Automobiles & Furniture (GST 2.0)
  ('87032191', 1400, 1400, 2800, 100, 0, '2017-07-01', '2025-09-21', 'CBIC Notif 01/2017-CT(R) Sch IV + 1% Cess (Small Cars)', 1, 'Approved'),
  ('87032191', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Small Cars <=1200cc 28% -> 18%)', 2, 'Approved'),
  ('87032391', 2000, 2000, 4000, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Luxury SUVs >1500cc 40% Demerit)', 1, 'Approved'),
  ('87042219', 1400, 1400, 2800, 0, 0, '2017-07-01', '2025-09-21', 'CBIC Notification 01/2017-CT(R) Sch IV (Goods Trucks 28%)', 1, 'Approved'),
  ('87042219', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Goods Trucks 28% -> 18%)', 2, 'Approved'),
  ('87112029', 1400, 1400, 2800, 0, 0, '2017-07-01', '2025-09-21', 'CBIC Notification 01/2017-CT(R) Sch IV (Motorcycles <=350cc 28%)', 1, 'Approved'),
  ('87112029', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Motorcycles <=350cc 28% -> 18%)', 2, 'Approved'),
  ('87113020', 2000, 2000, 4000, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) GST 2.0 (Motorcycles >350cc 40% Demerit)', 1, 'Approved'),
  ('94036000', 900, 900, 1800, 0, 0, '2025-09-22', NULL, 'CBIC Notification 09/2025-CT(R) Sch II (Wooden Furniture 18%)', 1, 'Approved'),

  -- Services SAC 99xxxx (2025-2026 Current)
  ('995411', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Commercial Construction 18%)', 1, 'Approved'),
  ('995413', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Civil & Infrastructure Works 18%)', 1, 'Approved'),
  ('996111', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Wholesale Trade Services 18%)', 1, 'Approved'),
  ('996311', 250, 250, 500, 0, 0, '2025-09-22', NULL, 'CBIC Notification 11/2017-CT(R) as amended GST 2.0 (Hotel <= Rs 7,500 @ 5%)', 1, 'Approved'),
  ('996331', 250, 250, 500, 0, 0, '2017-11-15', NULL, 'CBIC Notification 46/2017-CT(R) (Restaurant Services 5% without ITC)', 1, 'Approved'),
  ('996711', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Cargo Handling Services 18%)', 1, 'Approved'),
  ('996799', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Logistics & Warehousing 18%)', 1, 'Approved'),
  ('997113', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Banking & Financial Services 18%)', 1, 'Approved'),
  ('997132', 900, 900, 1800, 0, 0, '2017-07-01', '2025-09-21', 'CBIC Notification 11/2017-CT(R) (Life & Health Insurance 18%)', 1, 'Approved'),
  ('997132', 0, 0, 0, 0, 0, '2025-09-22', NULL, 'CBIC GST 2.0 Notification (Individual Life & Health Insurance 0% Exempt)', 2, 'Approved'),
  ('997212', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Commercial Renting 18%)', 1, 'Approved'),
  ('997311', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Equipment Leasing 18%)', 1, 'Approved'),
  ('998221', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (CA Audit & Tax Consultancy 18%)', 1, 'Approved'),
  ('998313', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (IT Infrastructure Services 18%)', 1, 'Approved'),
  ('998314', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Software & SaaS Services 18%)', 1, 'Approved'),
  ('998361', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Advertising Services 18%)', 1, 'Approved'),
  ('998521', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Security & Manpower Services 18%)', 1, 'Approved'),
  ('998719', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Plant Maintenance & AMC 18%)', 1, 'Approved'),
  ('999293', 900, 900, 1800, 0, 0, '2017-07-01', NULL, 'CBIC Notification 11/2017-CT(R) (Technical Training Services 18%)', 1, 'Approved');

-- Step 4: Register GST 2.0 & 2026 statutory rate overhaul rules in gst_rules
INSERT OR IGNORE INTO gst_rules (rule_code, rule_category, title, description, effective_from, source_citation, rule_payload, version, approval_status) VALUES
  ('RULE-GST2-2025', 'Tax Rates (GST 2.0)', 'GST 2.0 Rate Rationalization (5% / 18% / 40% Slabs)', 'Rationalizes primary GST slabs to 5% Merit, 18% Standard, and 40% Demerit. Reduces Cement (HSN 2523) from 28% to 18%, Packaging Cartons (4819) & Solar (85414300) from 12% to 5%, revises Coal (2701) from 5%+Rs 400/MT Cess to 18% with Nil Compensation Cess, and exempts individual Life & Health Insurance.', '2025-09-22', 'CBIC Notification 09/2025-CT(R) & 02/2025-Comp.Cess(R)', '{"slabs_pct":[0,5,18,40],"cement_2523_pct":18,"coal_2701_pct":18,"coal_cess_paise":0}', 1, 'Approved'),
  ('RULE-SCRAP-2026', '57th GST Council 2026', '2026 Scrap RCM Tightening & Sector Rate Updates', 'Effective 2026-11-01: enforces strict HSN-level reporting and RCM verification on plastic (3915), rubber/tyre (4004), metal (72-81), and e-waste (8549) scrap; reduces retreaded tractor tyres (40121990) to 5%.', '2026-11-01', 'CBIC Notifications 02/2026 to 10/2026-CT(R)', '{"retreaded_tractor_tyre_pct":5,"scrap_rcm_chapters":["3915","4004","7204","7404","7602","8549"]}', 1, 'Approved');
